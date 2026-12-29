"use strict";

// `node tools/lu-update.js move-world --from "<old LU folder>"`, run in the NEW LU folder: bring a played world over
// from an LU folder on an older EveJS. Guide: docs/LU-UPDATE-UPDATE.md, "Move a world to a new folder".
//
//   check both folders -> byte copy of the old folder's save, market, images, chat and LU settings (hotBackup.js)
//   -> put it in place (restore.js) -> raise the world-data level (update.js migrateSavedWorld). Starts nothing.
//
// The OLD folder is only read, and no database is ever opened there: even a read-only open makes -wal/-shm files.
// Its databases are read from a copy, or through SQLite's "immutable" mode when they were closed cleanly.
//
// One journal: the update tool's own state file. The server-start guard, the LU writer guard and the Rust market
// refuse while it exists, whatever wrote it. It goes from this file ("copying") to restore.js, back here ("placed"),
// to migrateSavedWorld, and is gone when the move is done. A stop before "placed" leaves the new folder as it was.

const fs = require("node:fs");
const path = require("node:path");
const { spawnSync } = require("node:child_process");
const { pathToFileURL } = require("node:url");

const backup = require("./backup.js");
const hotBackup = require("./hotBackup.js");
const inventoryModule = require("./inventory.js");
const runState = require("./state.js");
const stamp = require("./stamp.js");
const worldLevel = require("./worldLevel.js");
const worldUpgrade = require("./worldUpgrade.js");
const { createDryRunView, sweepLeftovers } = require("./dryRunView.js");
const { worldElsewhere } = require("../../server/src/_secondary/luWorldLevelGate");

const storeJob = require("./storeJob.js");
const { createTeller, timeLine } = require("./progress.js");

const { refusal, toAbs } = backup;
const { moveOf, moveCommand } = runState;
const OWN_TREE = path.resolve(__dirname, "..", "..");
const MIGRATIONS_REL = "tools/lu-update/migrations";
// The private copy, in the default backup root: never part of a backup, and only ever this command's.
const COPY_REL = `${backup.DEFAULT_BACKUP_ROOT}/.lu-move-world`;
const RECORD_REL = "_local/lu-update/world-move.json";
const SETTINGS = Object.freeze(["config/xeve.json", "evejs.config.x-eve.json", "evejs.config.x-eve.local.json"]);
// Player-made files the server keeps outside its database (config/dataRoot.js areas, and their older places).
const TREES = Object.freeze([
  "_local/gameStore/images", "_local/images", "_local/chat", "_local/skinr",
  "server/src/_secondary/image/generated/Character", "server/src/_secondary/image/generated/Alliance",
  "server/src/_secondary/data/chat",
]);
// Why everything else stays behind. First match wins; a file no line knows is named by its own path.
const LEFT_OUT = Object.freeze([
  [/^_local\/gameStore\/(data|content-packs)(\/|$)|^_local\/gameStore\/manifest\.json$|^server\/src\/gameStore\/data(\/|$)/,
    "game data and content packs: the new version has its own"],
  [/^_local\/gameStore\/moon-compositions/, "moon data: the new folder makes its own"],
  [/^_local\/sde(\/|$)/, "EVE data files: Setup brings them"],
  [/(^|\/)certs?(\/|$)|\.(pem|pfx|key)$|passphrase/i, "certificates: Setup makes new ones"],
  [/^config\/|^evejs\.config\.(local\.)?json$|^\.env|EvEJSConfig\.bat$|^docker-compose|^compose\./i,
    "EveJS settings: not carried, different values are listed below"],
  [/^externalservices\/market-server\/config\//, "market settings: not carried"],
  [/^_local\/lu-update(\/|$)|^_local\/lu-install(\/|$)|^_local\/(evejs-linux|living-universe|x-eve|config-backups|world-reset)/,
    "records of the old installation"],
  [/^_local\/gameStore\/lu-world-birth\.json$/, "records of the old installation"],
  [/^_local\/client-records(\/|$)/, "EVE client records: the new folder makes its own"],
  [/^_local\/(setup-state\.json|setup\.lock)$/, "Setup's note and lock: the new folder makes its own"],
  [/^prebuilt(\/|$)/, "ready-built program parts: the new folder has its own"],
  [/^\.evejs-installed-files\.json$|^_local\/\.evejs-(launcher|mod)-/, "the old folder's lists of its program files and mods: the new folder has its own"],
  [/^_local\/luMonitor(\/|$)/, "Monitor files: made again at the start"],
  [/^externalservices\/market-server\/data\//, "other market files: made again at the start"],
  [/logs?(\/|$)|\.log$|diagnostics|unclean-shutdown|tmp$/i, "logs and leftovers"],
]);

class Refused extends Error {
  constructor(refusals) {
    super(refusals[0].message);
    this.refusals = refusals;
  }
}
class SimulatedCrash extends Error {}

const failed = (refusals, extra = {}) => ({ ok: false, refusals, warnings: [], ...extra });
const caught = (code, error, next) => refusal(error.code && typeof error.code === "string" ? error.code : code, error.message, next);
const isUnder = (rel, tree) => rel.toLowerCase() === tree.toLowerCase() || rel.toLowerCase().startsWith(`${tree.toLowerCase()}/`);
const sizeText = (bytes) => bytes >= 1e9 ? `${(bytes / 1024 ** 3).toFixed(1)} GB` : `${Math.max(0.1, bytes / 1024 ** 2).toFixed(1)} MB`;

function realPath(folder) {
  try { return fs.realpathSync.native(folder); } catch { return null; }
}
function samePath(a, b) {
  const fold = (p) => process.platform === "win32" ? p.toLowerCase() : p;
  return fold(realPath(a) || path.resolve(a)) === fold(realPath(b) || path.resolve(b));
}

// ---------------------------------------------------------------------------------------------
// The journal. A restore or a migration that runs inside a move carries the move with it.

function readRecord(root) {
  const file = toAbs(root, RECORD_REL);
  if (!fs.existsSync(file)) return null;
  let value = null;
  try { value = JSON.parse(fs.readFileSync(file, "utf8")); } catch { /* said below */ }
  if (typeof value?.from !== "string") throw new Refused([unreadableRecord()]);
  return value;
}
const unreadableRecord = () => refusal("MOVE_RECORD_UNREADABLE", `The note about an earlier move into this folder (${RECORD_REL}) cannot be read.`,
  "Does this folder's server start and show your world? Then the move was finished. If not: set up another new LU folder, keep this one, and move into that one; the old folder is unchanged.");

function removeCopy(root) {
  fs.rmSync(toAbs(root, COPY_REL), { recursive: true, force: true, maxRetries: 3 });
}

// The world is in place and checked. The record comes before the copy goes, so a next run always knows whose world this is.
function settlePlaced(root, state) {
  const file = toAbs(root, RECORD_REL);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  backup.writeJsonAtomic(file, { format: 1, from: state.from, fromEvejsVersion: state.fromEvejsVersion ?? null,
    fromLuRelease: state.fromLuRelease ?? null, fromLevel: state.fromLevel ?? null, movedAt: state.startedAt, oldSaves: state.oldSaves });
  flush(file); // before the journal goes: after a power cut an unwritten file would be empty
  removeCopy(root);
}
function flush(file) {
  const fd = fs.openSync(file, "r+");
  try { fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
}

// The move whose world is in place already: its journal from "placed" (or the restore's "committed") on, else its record.
function placedMove(root, open) {
  if (open?.op === "move-world" && open.phase === "placed") return open;
  if (open?.afterRestore && open.phase === "committed") return moveOf(open);
  return !open || open.moveWorld ? readRecord(root) : null;
}

// Was the old folder used after its world was copied? The bytes answer, not a clock: a clock can be set back and a
// copied folder can lose or keep its times, and the world's identity stays the same however long it is played. A server
// that only ran, the market or a backup with this tool changes the bytes too; the message names them.
function savesOf(manifest) {
  const saves = {};
  for (const rel of [manifest.worldDatabase, manifest.marketDatabase].filter(Boolean)) {
    const entry = manifest.entries.find((item) => item.path === rel);
    saves[rel] = entry.sha256;
    for (const side of entry.sidecars || []) if (side.size > 0) saves[`${rel}${side.suffix}`] = side.sha256;
  }
  return saves;
}
async function refuseIfPlayedSince(ctx, move, finished) {
  const { oldRoot, newRoot, deps } = ctx;
  if (!move.oldSaves?.[inventoryModule.WORLD_REL]) throw new Refused([unreadableRecord()]);
  const elsewhere = worldElsewhere(oldRoot, null, "Move the world again.");
  if (elsewhere) throw new Refused([refusal("OLD_WORLD_ELSEWHERE", `In the old folder: ${elsewhere.message}`, elsewhere.next)]);
  const { worldDatabase, marketDatabase } = deps.buildInventory(oldRoot, { env: ctx.env }), changed = [];
  for (const rel of new Set([inventoryModule.WORLD_REL, worldDatabase, marketDatabase].filter(Boolean))) {
    const file = toAbs(oldRoot, rel);
    if (!fs.existsSync(file)) continue; // gone, so nothing newer there: the moved world may be the only one left
    for (const suffix of ["", "-wal", "-journal"]) {
      const used = fs.existsSync(file + suffix) && fs.statSync(file + suffix).size > 0;
      if ((used ? await backup.sha256File(file + suffix) : undefined) !== move.oldSaves[rel + suffix]) changed.push(rel + suffix);
    }
  }
  if (!changed.length) return;
  const at = new Date(move.movedAt || move.startedAt), when = Number.isNaN(at.getTime()) ? "" : ` (${at.toISOString().slice(0, 16).replace("T", " ")} UTC)`;
  throw new Refused([refusal("OLD_WORLD_PLAYED_SINCE",
    `The world in the old folder is newer than the one that was moved. The old folder was used after its world was copied${when}: played, its server or market started, or a backup made with the LU tool. What was played there since is not in this folder.`,
    [`Nothing is lost. The world with anything you played later is in the old folder: ${oldRoot}.`,
      finished ? `This folder (${newRoot}) has the world as it was at the copy, and what you played here since. Do not delete it: what you played here is only here. The two cannot be joined; choose the one you go on with.` : `This folder (${newRoot}) has the world as it was at the copy; it was never played here and the move into it is not finished.`,
      `To bring the old folder's world over: set up ANOTHER new, empty LU folder (Setup, no start), and in that folder run: ${moveCommand(oldRoot)}`,
      ...(finished ? ["To go on with the world in this folder: start its server; this move is finished."] : [])].join(" "),
    { oldFolder: oldRoot, newFolder: newRoot, copiedAt: move.movedAt || move.startedAt || null, changed })]);
}

/** For `recover` (update.js): finish a journal this file wrote. The caller holds the run lock. */
function recoverMove(root, state) {
  if (state.phase === "placed") {
    settlePlaced(root, state);
    runState.clearState(root);
    return { action: "world-placed", lines: ["The old world is in place. Its world data still has to be raised.",
      `Next: ${moveCommand(state.from)}`] };
  }
  if (state.phase !== "copying") throw new Error(`Unknown phase of a world move: ${state.phase}`);
  removeCopy(root);
  runState.clearState(root);
  return { action: "cleaned-up", lines: ["The cut-off move had not changed this folder's data yet. Its copy is removed.",
    `Next: ${moveCommand(state.from)}`] };
}

// ---------------------------------------------------------------------------------------------
// What moves

function selectFiles(inventory) {
  const wanted = (entry) => entry.path === inventory.worldDatabase || entry.path === inventory.marketDatabase ||
    SETTINGS.some((rel) => rel.toLowerCase() === entry.path.toLowerCase()) || TREES.some((tree) => isUnder(entry.path, tree));
  // SQLite's own side files travel with their database, not as files of their own.
  const entries = inventory.entries.filter((entry) => wanted(entry));
  const left = new Map();
  const leave = (rel) => {
    const reason = LEFT_OUT.find(([pattern]) => pattern.test(rel))?.[1] || `no part of the saved world that this command knows, so it is not copied: ${rel}`;
    left.set(reason, (left.get(reason) || 0) + 1);
  };
  for (const entry of inventory.entries) if (!wanted(entry) && !entry.sqliteMain) leave(entry.path);
  let bytes = 0;
  for (const entry of entries) {
    bytes += entry.size;
    if (entry.sqlite !== "main") continue;
    try { bytes += fs.statSync(`${entry.absPath}-wal`).size; } catch { /* closed cleanly */ }
  }
  const estimate = Math.ceil(bytes * 1.1);
  return { entries, bytes, left, inventory: { ...inventory, entries, excluded: [],
    totals: { ...inventory.totals, files: entries.length, bytes, estimateBytes: bytes, neededBytes: estimate } } };
}

// Name, size and times of everything the old folder keeps: the same before and after, or something else wrote there.
function folderList(inventory) {
  const out = new Map();
  for (const entry of inventory.entries) {
    for (const suffix of entry.sqlite === "main" ? ["", "-wal", "-shm", "-journal"] : [""]) {
      const file = `${entry.absPath}${suffix}`;
      try {
        const st = fs.lstatSync(file, { bigint: true });
        out.set(`${entry.path}${suffix}`, `${st.size}:${st.mtimeNs}:${st.ctimeNs}:${st.ino}`);
      } catch (error) {
        if (error.code !== "ENOENT") throw error;
      }
    }
  }
  return out;
}
// The same list made anew, so that a file that was not there before is seen too.
const listNow = (ctx) => folderList(ctx.deps.buildInventory(ctx.oldRoot, { env: ctx.env }));
function listChanges(before, after) {
  return [...new Set([...before.keys(), ...after.keys()])].filter((rel) => before.get(rel) !== after.get(rel)).sort();
}

// ---------------------------------------------------------------------------------------------
// Looking into a database without touching its folder

function closedCleanly(file) {
  if (/^[\\/]{2}/.test(file)) return false; // a network path has no immutable form: read from a copy
  return ["-wal", "-journal"].every((suffix) => {
    try { return fs.statSync(file + suffix).size === 0; } catch (error) {
      if (error.code === "ENOENT") return true;
      throw error;
    }
  });
}
// SQLite's immutable mode makes no side files and takes no lock; it also reads no -wal, so only for a clean database.
function immutable(file, windows = process.platform === "win32") {
  const url = pathToFileURL(file, { windows });
  url.searchParams.set("immutable", "1");
  return url;
}

// Everything in the saved world and market that would stop the move later. `world` and `market` name a database this
// run may read: the immutable form, or a private copy (`full`: also check the whole file).
async function databaseProblems({ world, market, steps, codeRoot, full = false }) {
  const out = [];
  const keep = "The old folder is unchanged; go on playing there.";
  try {
    const target = worldLevel.codeWorldDataLevel(steps);
    const { level } = worldLevel.readWorldLevel(world);
    if (level < 1) {
      out.push(refusal("OLD_WORLD_TOO_OLD", "The old folder's world has no LU world-data level, so this release cannot take it over.",
        "Update the old folder to LU 1.0.2 first, start it once, then move the world."));
    } else if (level > target) {
      out.push(refusal("WORLD_NEWER", `The old folder's world is at world-data level ${level}, newer than this release understands (${target}).`,
        "Move it into a folder with that LU release or a newer one."));
    } else {
      const format = worldLevel.checkWorldFormat({ dbPath: world, tree: codeRoot });
      if (format) out.push(refusal(format.code, format.message, "Move it into a folder with a newer LU release."));
      else worldUpgrade.plan({ dbPath: world, codeRoot, steps, targetLevel: target });
    }
  } catch (error) {
    const ref = caught("WORLD_UNREADABLE", error, keep);
    if (ref.code === "LU_MIGRATION_HISTORY_CHANGED" && lineEndsWereChanged(codeRoot)) {
      ref.message = "The line ends of this new folder's program files were changed when it was copied, so they no longer match what LU released.";
      ref.next = "Get the folder again without changing line ends: a fresh `git clone` keeps them (.gitattributes), or unpack the release.";
    }
    out.push(ref);
  }
  for (const [name, file] of [["saved world", world], ["market", market]]) {
    if (!file) continue;
    try {
      worldUpgrade.probeOutbox(file);
      if (full) {
        const check = await storeJob.runStoreJob("quickCheck", [file]); // in a thread: the progress lines go on
        if (!check.ok) out.push(refusal("OLD_DATABASE_DAMAGED", `The old folder's ${name} is damaged (${check.result.slice(0, 3).join("; ")}).`,
          "Restore a good backup in the old folder first, then move the world."));
      }
    } catch (error) {
      if (!out.some((ref) => ref.message === error.message)) out.push(caught("OLD_DATABASE_UNREADABLE", error, `Start and stop the old folder's LU once, then try again. ${keep}`));
    }
  }
  return out;
}

function lineEndsWereChanged(codeRoot) {
  const dir = toAbs(codeRoot, MIGRATIONS_REL);
  return fs.readdirSync(dir).filter((name) => name.endsWith(".js")).some((name) => fs.readFileSync(path.join(dir, name)).includes("\r\n"));
}

// ---------------------------------------------------------------------------------------------
// Is something running

function clientRunning() {
  if (process.platform === "win32") {
    const found = spawnSync("tasklist", ["/FI", "IMAGENAME eq exefile.exe", "/FO", "CSV", "/NH"], { encoding: "utf8", windowsHide: true, timeout: 20000 });
    return found.status === 0 ? /exefile\.exe/i.test(found.stdout) : null;
  }
  if (process.platform !== "linux") return null;
  try {
    return fs.readdirSync("/proc").filter((name) => /^\d+$/.test(name)).some((pid) => {
      // The program itself (its first word), not a text that names it.
      try { return /(^|[\\/])exefile\.exe$/i.test(fs.readFileSync(`/proc/${pid}/cmdline`, "utf8").split("\0")[0]); } catch { return false; }
    });
  } catch { return null; }
}

async function runningProblems(oldRoot, newRoot, ctx) {
  const { deps, env = process.env } = ctx;
  const rest = Object.fromEntries(Object.entries(env).filter(([name]) => !inventoryModule.DATA_ROOT_VARIABLES.includes(name)));
  const out = [];
  const add = (ref, folder) => {
    // Both folders normally use the same ports: name an open port once.
    if (!out.some((known) => known.code === ref.code && known.message.startsWith(ref.message))) out.push({ ...ref, message: `${ref.message} (${folder})` });
  };
  for (const [folder, root] of [["old folder", oldRoot], ["new folder", newRoot]]) {
    const world = toAbs(root, inventoryModule.WORLD_REL);
    const readable = fs.existsSync(world) && closedCleanly(world);
    const result = await deps.checkServersStopped(root, { env: rest, skipWorld: !readable, readFile: () => immutable(world) });
    for (const ref of result.refusals || []) add(ref, folder);
    if (deps.launcherRunning(root)) add(refusal("SERVER_RUNNING", "A server, market or launcher program of this folder is running.", "Stop it, then run the command again."), folder);
    const lock = backup.checkRunLock(root);
    if (!lock.ok && !(root === newRoot && ctx.lockHeld)) add(lock.refusals[0], folder);
  }
  const client = deps.clientRunning();
  if (client) out.push(refusal("CLIENT_RUNNING", "The EVE client is running.", "Close the game, then run the command again."));
  const unknown = "Could not check whether the EVE client is running. Close it before you go on.";
  if (client === null && !ctx.notes.includes(unknown)) ctx.notes.push(unknown);
  return out;
}

// ---------------------------------------------------------------------------------------------
// The two folders

// `p`: path.win32 or path.posix in the tests of path forms.
function isInside(child, parent, p = path) {
  const rel = p.relative(parent, child);
  return rel !== "" && rel !== ".." && !rel.startsWith(`..${p.sep}`) && !p.isAbsolute(rel);
}

function folderProblems(oldRoot, newRoot) {
  const oldReal = realPath(oldRoot), newReal = realPath(newRoot);
  if (!oldReal || !fs.statSync(oldReal).isDirectory()) {
    return [refusal("OLD_FOLDER_MISSING", `There is no folder at ${oldRoot}.`, "Name the old LU folder with --from \"<folder>\".")];
  }
  if (samePath(oldReal, newReal)) {
    return [refusal("SAME_FOLDER", "The old and the new folder are the same.", "Run the command in the NEW folder and name the OLD one with --from.")];
  }
  if (isInside(oldReal, newReal) || isInside(newReal, oldReal)) {
    return [refusal("FOLDER_INSIDE", "One of the two folders is inside the other.", "Put the new folder beside the old one.")];
  }
  return [];
}

function oldFolderProblems(root, ctx) {
  const out = [];
  if (!inventoryModule.STOCK_INSTALL_MARKERS.every((rel) => fs.existsSync(toAbs(root, rel))) ||
      !fs.existsSync(toAbs(root, "server/src/_secondary/luWriterStartGuard.js"))) {
    out.push(refusal("OLD_NOT_LU", `${root} is not a Living Universe folder.`, "Name the folder you play LU in with --from."));
    return out;
  }
  const state = runState.readState(root);
  if (state) out.push(refusal("OLD_UNFINISHED", `An LU ${state.op || "update"} in the old folder did not finish.`,
    `In the old folder run 'node tools/lu-update.js recover', then try again.`));
  const elsewhere = worldElsewhere(root, null, "Move the world again.");
  if (elsewhere) out.push(refusal("OLD_WORLD_ELSEWHERE", `In the old folder: ${elsewhere.message}`, elsewhere.next));
  const facts = ctx.oldFacts = backup.installFacts(root);
  const order = stamp.compareVersions(facts.evejsVersion, ctx.newVersion);
  if (order === null) out.push(refusal("OLD_VERSION_UNKNOWN", `The old folder's EveJS version (${facts.evejsVersion ?? "none"}) cannot be compared with this one (${ctx.newVersion ?? "none"}).`,
    "Check config/version.json in both folders."));
  else if (order > 0) out.push(refusal("OLD_IS_NEWER", `The old folder has EveJS ${facts.evejsVersion}, newer than this folder's ${ctx.newVersion}.`,
    "Move the world into a folder with the same or a newer EveJS version."));
  const inventory = ctx.oldInventory = ctx.deps.buildInventory(root, { env: ctx.env });
  // Behind a linked folder the inventory sees no world; the link is named below.
  if (!inventory.worldDatabase && !fs.existsSync(toAbs(root, inventoryModule.WORLD_REL))) out.push(refusal("OLD_WORLD_MISSING", "The old folder has no saved world.", "Name the folder you play LU in with --from."));
  if (inventory.marketDatabaseOverride) out.push(refusal("OLD_MARKET_ELSEWHERE", `The old folder keeps its market file at a place of its own (${inventory.marketDatabaseOverride}).`,
    `Put it back to ${inventoryModule.marketSettings(ctx.newRoot).dbAbs.replace(ctx.newRoot, root)} and remove storage.database_path from the old folder's market-server.local.toml, then try again.`));
  const picked = ctx.picked = selectFiles(inventory);
  for (const entry of picked.entries) if (entry.type === "link") {
    out.push(refusal("OLD_LINK", `${entry.path} in the old folder is a link; the move copies only real files.`, "Replace the link with the real file or folder, then try again."));
  }
  for (const tree of [...TREES, "_local", "_local/gameStore"]) {
    let st = null;
    try { st = fs.lstatSync(toAbs(root, tree)); } catch { continue; }
    if (st.isSymbolicLink() && !out.some((ref) => ref.message.startsWith(`${tree} `))) {
      out.push(refusal("OLD_LINK", `${tree} in the old folder is a link; the move copies only real files.`, "Replace the link with the real folder, then try again."));
    }
  }
  const unreadable = (inventory.preservationIssues || []).filter((issue) => issue.code === "UNREADABLE_PERSISTENT_DIRECTORY" && TREES.concat("_local").some((tree) => isUnder(issue.path, tree) || isUnder(tree, issue.path)));
  for (const issue of unreadable) out.push(refusal("OLD_UNREADABLE", `The folder ${issue.path} in the old folder cannot be read.`, "Check its permissions, then try again."));
  for (const entry of picked.entries) if (entry.sqlite === "main") {
    try {
      if (fs.statSync(`${entry.absPath}-journal`).size > 0) out.push(refusal("OLD_STORE_NOT_CLEAN", `${entry.path} in the old folder was cut off while it was saving.`,
        "Start the old folder's LU once and stop it normally, then try again."));
    } catch { /* none */ }
  }
  return out;
}

function newFolderProblems(root, ctx) {
  const { deps, codeRoot, steps } = ctx;
  const out = [];
  const setup = "Run Setup in this new folder (SetupEveJS.bat on Windows), do not start the server, then try again.";
  const shape = deps.detectInstallShape(root);
  if (!shape.backupAllowed) out.push(shape.refusal || refusal("UNKNOWN_SHAPE", "The new folder is not a complete LU folder.", "Unpack the LU release again."));
  if (stamp.readEvejsVersion(codeRoot) !== ctx.newVersion) out.push(refusal("NEW_VERSION_DIFFERS", "The new folder's config/version.json does not belong to this release.", "Unpack the LU release again."));
  const elsewhere = worldElsewhere(root, null, "Move the world again.");
  if (elsewhere) out.push(refusal("NEW_WORLD_ELSEWHERE", `The new folder does not keep its world in its own _local/gameStore. ${elsewhere.message}`,
    "Make a new LU folder without that file, run Setup there, and move the world into it."));
  else {
    // The variables count for both folders: said once, here.
    const override = deps.dataRootOverride(root, ctx.env);
    if (override) out.push(override);
  }
  try {
    const tables = deps.inspectStaticData(root);
    if (tables.status !== "current") out.push(refusal("NEW_NOT_SET_UP", `The new folder has no usable game data yet. ${tables.message}`, setup));
  } catch (error) { out.push(caught("NEW_NOT_SET_UP", error, setup)); }
  if (!deps.hasModules(root)) out.push(refusal("NEW_NOT_SET_UP", "The new folder's Node modules are not installed yet.", setup));
  const world = toAbs(root, inventoryModule.WORLD_REL);
  if (!ctx.placed && !untouchedStore(world, codeRoot, true)) {
    out.push(newWorldPlayed());
  }
  const writer = deps.checkWorldWriterBaseline(root);
  if (!writer.ok) out.push(refusal(writer.code, writer.message, writer.next));
  if (ctx.oldInventory?.marketDatabase || ctx.placed) {
    const market = deps.checkWriterBaseline(root, { platform: ctx.platform });
    if (!market.ok) out.push(refusal(market.code, "The new folder's market program is not built or does not belong to this release.",
      "In the new folder run 'node tools/lu-update.js build-market' (it needs Rust), then try again."));
    const oldRel = ctx.oldInventory?.marketDatabase, newAbs = inventoryModule.marketSettings(root).dbAbs;
    if (oldRel && path.relative(toAbs(root, oldRel), newAbs)) out.push(refusal("NEW_MARKET_ELSEWHERE", `The new folder is set to keep its market file at ${newAbs}.`,
      "Remove storage.database_path from the new folder's market-server.local.toml, then try again."));
  }
  for (const tree of ["_local", "_backup", "_backup/lu-data", "config", "externalservices/market-server/data", ...TREES]) {
    for (let rel = tree; rel !== "."; rel = path.posix.dirname(rel)) {
      let st = null;
      try { st = fs.lstatSync(toAbs(root, rel)); } catch { continue; }
      if (!st.isSymbolicLink() || out.some((ref) => ref.message.startsWith(`${rel} `))) continue;
      out.push(refusal("NEW_LINK", `${rel} in the new folder is a link; the move would write through it.`, "Replace the link with a real folder, then try again."));
    }
  }
  // The raise backs up everything this folder keeps and refuses what it cannot: said here, before the world is in place.
  for (const issue of deps.buildInventory(root, { env: ctx.env }).preservationIssues || []) {
    if (out.some((ref) => ref.message.startsWith(`${issue.path} `) || ref.code === "NEW_MARKET_ELSEWHERE" && issue.code === "EXTERNAL_MARKET_DATABASE")) continue;
    out.push(/LINKED/.test(issue.code) ? refusal("NEW_LINK", `${issue.path} in the new folder is a link; the backup before the world data is raised needs the real file.`, "Replace the link with the real file or folder, then try again.")
      : refusal("NEW_UNREADABLE", `${issue.path} in the new folder cannot be read or lies outside it.`, "Check its place and permissions, then try again."));
  }
  if (steps.length === 0) out.push(refusal("MODULES_MISSING", "This LU release has no world-data steps.", "Unpack the LU release again."));
  return out;
}

const newWorldPlayed = () => refusal("NEW_WORLD_PLAYED", "The new folder already has a world of its own (its server was started before). The move never overwrites a world.",
  "Make a new, empty LU folder, run Setup there, and move the world before its first start.");

// Only a database the stock Setup made and nothing wrote to. Anything that cannot be read counts as played.
function untouchedStore(file, codeRoot, missingIsFine = false) {
  if (missingIsFine && !fs.existsSync(file)) return true;
  if (!closedCleanly(file)) return false;
  const { DatabaseSync } = require("node:sqlite");
  let db = null;
  try {
    db = new DatabaseSync(immutable(file), { readOnly: true });
    return worldLevel.isPristineSharedStore(db, codeRoot);
  } catch { return false; } finally { db?.close(); }
}

// The LU settings go over byte for byte, so the new server must accept them as they are. The server's own config code
// answers that, on a private folder: the new folder's EveJS settings with the old folder's LU settings.
function settingsReport(oldRoot, newRoot, scratch) {
  const { createConfigManager } = require("../../server/src/config/manager");
  const definitions = require("../../server/src/config/schema");
  const put = (from, rel) => {
    const source = toAbs(from, rel), target = toAbs(scratch, rel);
    if (!fs.existsSync(source)) return;
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.copyFileSync(source, target);
  };
  const own = fs.readdirSync(toAbs(newRoot, "config")).filter((name) => name.endsWith(".json")).map((name) => `config/${name}`);
  for (const rel of own) if (!SETTINGS.includes(rel)) put(newRoot, rel);
  // A settings file the old folder lacks keeps the new folder's copy, exactly as the move leaves it.
  for (const rel of SETTINGS) put(fs.existsSync(toAbs(oldRoot, rel)) ? oldRoot : newRoot, rel);
  const problems = [];
  let added = [], manager = null;
  try {
    manager = createConfigManager({ rootDir: scratch, schemaDefinitions: definitions });
    const now = manager.getConfigStateSnapshot();
    added = require("../../server/src/config/schema/xeve").map((entry) => entry.key)
      .filter((key) => now.sources[key] === "default").map((key) => ({ key, value: now.defaults[key] }));
  } catch (error) {
    problems.push(refusal("SETTINGS_NOT_ACCEPTED", `The new version does not accept the old folder's LU settings: ${error.message}`,
      "Correct these settings in the old folder (its LU Monitor or config/xeve.json), then try again."));
  }
  return { problems, added, changed: settingDifferences(oldRoot, newRoot, manager) };
}

// Settings that are gone, with the normal value they had: a folder that still has it was never changed by the player.
const GONE_AT_NORMAL = Object.freeze({
  "world.json:wormholes.wormholeSleeperGuardsEnabled": true, // LU 1.0.2; EveJS places them itself now
  "mining.json:npcFleets.miningNpcCustodyPersistenceEnabled": true, // 1.0 to 1.0.3; always on now
  "mining.json:npcFleets.miningNpcEconomyDeliveryEnabled": true, // 1.0 to 1.0.3; always on now
});

// EveJS settings the old folder has set to something else than the new folder will use. Read as plain JSON: the old
// folder's own code is never loaded, it could open its save.
function settingDifferences(oldRoot, newRoot, manager) {
  const read = (root, name) => {
    try { return JSON.parse(fs.readFileSync(toAbs(root, `config/${name}`), "utf8").replace(/^\uFEFF/, "")) || {}; } catch { return null; }
  };
  const normal = new Map((manager?.getConfigDefinitions() || []).map((entry) => [`${entry.configFile}.json:${entry.configPath.join(".")}`, entry.defaultValue]));
  const out = [];
  for (const name of fs.readdirSync(toAbs(oldRoot, "config")).filter((file) => file.endsWith(".json")).sort()) {
    if (["xeve.json", "version.json", "lu-version.json"].includes(name)) continue;
    const mine = read(oldRoot, name), next = read(newRoot, name) || {};
    if (!mine) { out.push({ file: `config/${name}`, key: "(whole file)", value: "could not be read", next: undefined }); continue; }
    for (const [section, values] of Object.entries(mine)) {
      const rows = values && typeof values === "object" && !Array.isArray(values) ? Object.entries(values).map(([key, value]) => [`${section}.${key}`, value, next[section]?.[key]])
        : [[section, values, next[section]]];
      for (const [key, value, current] of rows) {
        const now = current === undefined ? normal.get(`${name}:${key}`) : current;
        if (now === undefined && GONE_AT_NORMAL[`${name}:${key}`] === value) continue;
        if (JSON.stringify(value) !== JSON.stringify(now)) out.push({ file: `config/${name}`, key, value, next: now });
      }
    }
  }
  return out;
}

// ---------------------------------------------------------------------------------------------

function resolveDeps(given = {}) {
  const repair = require("./repair.js");
  const root = OWN_TREE;
  return {
    buildInventory: inventoryModule.buildInventory, detectInstallShape: inventoryModule.detectInstallShape,
    checkServersStopped: inventoryModule.checkServersStopped, checkDiskSpace: inventoryModule.checkDiskSpace,
    dataRootOverride: (folder, env) => backup.dataRootOverrideRefusal({ dataRootOverride: dataRootVariables(env) }, folder),
    launcherRunning: repair.launcherRunning, clientRunning,
    checkWorldWriterBaseline: worldUpgrade.checkWriterBaseline,
    checkWriterBaseline: require("./marketProgram.js").checkWriterFenceBaseline,
    hasModules: (folder) => fs.existsSync(path.join(folder, "server/node_modules/better-sqlite3")) || fs.existsSync(path.join(folder, "node_modules/better-sqlite3")),
    inspectStaticData(folder) {
      const builds = require(path.join(root, "server/src/gameStore/releaseBuilds"));
      return require(path.join(root, "server/src/gameStore/staticDataBuild")).inspectInstalledStaticData({
        storeRoot: path.join(folder, "_local/gameStore"), dataDir: path.join(folder, "_local/gameStore/data"),
        expectedBuild: builds.RELEASE_CLIENT_BUILD, expectedSdeBuild: builds.RELEASE_SDE_BUILD });
    },
    snapshot: hotBackup.createFastSnapshot,
    restore: (...args) => require("./restore.js").restoreBackup(...args),
    migrate: (...args) => require("./update.js").migrateSavedWorld(...args),
    recover: (...args) => require("./update.js").recover(...args),
    updateDeps: undefined,
    ...given,
  };
}
function dataRootVariables(env = process.env) {
  return Object.fromEntries(inventoryModule.DATA_ROOT_VARIABLES.filter((name) => String(env[name] || "").trim()).map((name) => [name, env[name]]));
}

function planLines(ctx, report) {
  const { picked, oldInventory: inventory } = ctx;
  const group = (label, test) => {
    const rows = picked.entries.filter(test);
    if (!rows.length) return [];
    const bytes = rows.reduce((sum, row) => sum + row.size + (row.sqlite === "main" && fs.existsSync(`${row.absPath}-wal`) ? fs.statSync(`${row.absPath}-wal`).size : 0), 0);
    return [`  ${label}: ${rows.length === 1 ? rows[0].path : `${rows.length} files`}, ${sizeText(bytes)}`];
  };
  const inTree = (entry) => TREES.some((tree) => isUnder(entry.path, tree));
  const show = (value) => JSON.stringify(value);
  // A setting this version no longer has cannot be set again: all of them in one line, by name, since what a player had
  // switched off may be always on now. A file nothing could read stays listed.
  const gone = report.changed.filter((row) => row.next === undefined && row.key !== "(whole file)");
  const differ = report.changed.filter((row) => !gone.includes(row));
  return [
    `From: ${ctx.oldRoot} (EveJS ${ctx.oldFacts.evejsVersion}, LU ${ctx.oldFacts.luStamp?.luRelease ?? "without a release number"})`,
    `To:   ${ctx.newRoot} (EveJS ${ctx.newVersion})`,
    "Moves:",
    ...group("saved world", (entry) => entry.path === inventory.worldDatabase),
    ...group("market", (entry) => entry.path === inventory.marketDatabase),
    ...group("images and chat", inTree),
    ...group("LU settings, unchanged", (entry) => SETTINGS.includes(entry.path)),
    ...(inventory.marketDatabase ? [] : ["  no market file: the old folder has none, the new folder keeps its own"]),
    "Stays behind:",
    ...[...picked.left].map(([reason, count]) => `  ${count} file${count === 1 ? "" : "s"}: ${reason}`),
    ...(report.added.length ? ["New LU settings, on their normal value:", ...report.added.map((row) => `  ${row.key} = ${show(row.value)}`)] : []),
    ...(differ.length ? ["EveJS settings that differ. They are not carried; set them again in the new folder if you want them:",
      ...differ.map((row) => row.next === undefined ? `  ${row.file}: could not be read`
        : `  ${row.file}: ${row.key} = ${show(row.value)} (new folder: ${show(row.next)})`)] : []),
    ...(gone.length ? [`${gone.length === 1 ? "1 setting you had changed no longer exists and is ignored" : `${gone.length} settings you had changed no longer exist and are ignored`}: ${
      gone.slice(0, 12).map((row) => row.key).join(", ")}${gone.length > 12 ? `, and ${gone.length - 12} more` : ""}`] : []),
    `Needs ${sizeText(ctx.neededBytes)} free on the new folder's drive.`,
    timeLine({ bytes: picked.bytes, files: picked.entries.filter((entry) => entry.sqlite === "main").map((entry) => entry.absPath) }),
    "The old folder is only read. It stays your way back.",
    ...ctx.notes.map((note) => `Note: ${note}`),
  ];
}

// Every check of both folders, together; writes nothing in either. Asked before the question and again after it.
async function checkBothFolders(ctx, options, { databases = true } = {}) {
  const { oldRoot, newRoot, codeRoot, deps } = ctx;
  ctx.notes = [];
  const view = createDryRunView(newRoot);
  try {
    const problems = [...oldFolderProblems(oldRoot, ctx), ...newFolderProblems(newRoot, ctx)];
    problems.push(...await runningProblems(oldRoot, newRoot, ctx));
    let report = { added: [], changed: [] };
    if (ctx.picked) {
      report = settingsReport(oldRoot, newRoot, path.join(view.dir(), "settings"));
      problems.push(...report.problems);
      // Placed once; then migrate wants its backup and its trial copy (1.1 each) of all this folder's own data.
      const own = deps.buildInventory(newRoot, { env: options.env }).totals.estimateBytes;
      ctx.neededBytes = Math.ceil(ctx.picked.bytes * 3.4 + own * 2.2);
      const disk = deps.checkDiskSpace({ installRoot: newRoot, neededBytes: 0, installNeededBytes: ctx.neededBytes });
      // The private copy lies on the same drive and is in the sum: one shortage, said once.
      const short = disk.refusals.filter((ref) => ref.code === "LOW_DISK_INSTALL");
      problems.push(...(short.length ? short : disk.refusals).map((ref) => ({ ...ref, message: ref.message.replace("for the update", "for the move") })));
    }
    const world = ctx.oldInventory?.worldDatabase ? toAbs(oldRoot, ctx.oldInventory.worldDatabase) : null;
    const market = ctx.oldInventory?.marketDatabase ? toAbs(oldRoot, ctx.oldInventory.marketDatabase) : null;
    const stores = [world, market].filter(Boolean);
    const quiet = !problems.some((ref) => /RUNNING|PORT_OPEN|LEASE|IN_PROGRESS|NOT_CLEAN/.test(ref.code));
    if (!databases) {
      // checked on the copy
    } else if (world && stores.every(closedCleanly)) {
      problems.push(...await databaseProblems({ world: immutable(world), market: market && immutable(market), steps: ctx.steps, codeRoot }));
    } else if (world && options.dryRun && quiet) {
      // Newest saves are still in the -wal: only a private copy, outside both folders, shows them.
      const room = await view.prepare(stores);
      if (!room.ok) problems.push(lowDisk(room));
      else {
        problems.push(...await leaseProblems(oldRoot, ctx, view.read(world)));
        problems.push(...await databaseProblems({ world: view.read(world), market: market && view.read(market), steps: ctx.steps, codeRoot }));
      }
    }
    return { problems, report };
  } finally { await view.dispose(); }
}

/**
 * moveWorld(newRoot, oldRoot, { dryRun, yes, confirm(lines), log, env, platform, deps, codeRoot, onStep, simulateCrashAt })
 *   -> { ok: true, action: "moved" | "already-moved" | "planned", lines, warnings }
 *    | { ok: false, refusals: [every problem found], warnings, crashed? }
 * codeRoot (tests): the tree whose code and migration steps are used; normally the new folder itself.
 */
async function moveWorld(installRoot, sourceRoot, options = {}) {
  const newRoot = path.resolve(installRoot), oldRoot = path.resolve(sourceRoot);
  const log = options.log || (() => {});
  const codeRoot = options.codeRoot || newRoot;
  const deps = resolveDeps(options.deps);
  const at = (step) => {
    if (options.simulateCrashAt?.(step)) throw new SimulatedCrash(step);
    options.onStep?.(step);
  };
  const ctx = { newRoot, oldRoot, codeRoot, deps, env: options.env, platform: options.platform, notes: [], lockHeld: false, placed: false,
    newVersion: stamp.readEvejsVersion(newRoot) };
  let lock = null, view = null, state = null;
  const teller = createTeller({ log, everyMs: options.tellEveryMs });
  try {
    const wrongFolders = folderProblems(oldRoot, newRoot);
    if (wrongFolders.length) throw new Refused(wrongFolders);

    // 1. An earlier run that was cut off: finish or undo its open step, then go on from what is there.
    const open = runState.readState(newRoot);
    let before = null, compared = false;
    if (open) {
      const move = moveOf(open);
      if (!move) throw new Refused([refusal("RUN_UNFINISHED", `An LU ${open.op || "update"} in the new folder did not finish.`, `${runState.recoverHint(newRoot, open)} to finish it, then try again.`)]);
      if (!samePath(move.from, oldRoot)) throw new Refused([refusal("OTHER_MOVE_UNFINISHED", `A move from ${move.from} into this folder did not finish.`, `Finish it first: ${moveCommand(move.from)}`)]);
      // Before the open step is put in order: a refusal leaves both folders as they are.
      const placed = placedMove(newRoot, open);
      if (placed && samePath(placed.from, oldRoot)) {
        before = listNow(ctx);
        await refuseIfPlayedSince(ctx, placed, false);
        compared = true;
      }
      if (options.dryRun) throw new Refused([refusal("MOVE_UNFINISHED", "An earlier move from this old folder was cut off.", `Run it again without --dry-run to finish it: ${moveCommand(oldRoot)}`)]);
      log("An earlier move was cut off. Putting its open step in order first.");
      const recovered = await deps.recover(newRoot, { deps: deps.updateDeps, env: options.env, restoreDeps: { checkServersStopped: deps.checkServersStopped, ...options.restoreDeps } });
      if (!recovered.ok) return failed(recovered.refusals, { warnings: recovered.warnings || [] });
    }
    const record = readRecord(newRoot);
    ctx.steps = worldLevel.loadSteps(toAbs(codeRoot, MIGRATIONS_REL));
    const target = worldLevel.codeWorldDataLevel(ctx.steps);
    if (record) {
      if (!samePath(record.from, oldRoot)) throw new Refused([refusal("OTHER_WORLD_MOVED", `This folder already has the world from ${record.from}.`, "Make a new LU folder for another world.")]);
      ctx.placed = true;
    }
    if (!options.dryRun) {
      lock = backup.acquireRunLock(newRoot, { command: "move-world" });
      if (!lock.ok) throw new Refused(lock.refusals);
      ctx.lockHeld = true;
    }
    if (ctx.placed) {
      const world = toAbs(newRoot, inventoryModule.WORLD_REL);
      let level;
      if (closedCleanly(world)) ({ level } = worldLevel.readWorldLevel(immutable(world)));
      else {
        view = createDryRunView(newRoot);
        const room = await view.prepare([world]);
        if (!room.ok) throw new Refused([lowDisk(room)]);
        ({ level } = worldLevel.readWorldLevel(view.read(world)));
      }
      if (!compared) {
        before = listNow(ctx);
        await refuseIfPlayedSince(ctx, record, level >= target);
      }
      if (level >= target) return { ok: true, action: "already-moved", warnings: [], refusals: [],
        lines: [`The world from ${record.from} was already moved into this folder. Nothing was done.`] };
      if (options.dryRun) return { ok: true, action: "planned", dryRun: true, warnings: [], refusals: [],
        lines: [`The world from ${record.from} is in this folder. Its world data still has to be raised to level ${target}.`] };
    } else {
      // 2. Every check, together, before anything is written.
      for (const line of sweepLeftovers(newRoot)) log(line);
      if (!options.dryRun) removeCopy(newRoot); // no journal: a copy still here is left over, and in the way of the space check
      const { problems, report } = await checkBothFolders(ctx, options);
      if (problems.length) throw new Refused(problems);
      const lines = planLines(ctx, report);
      at("checked");
      if (options.dryRun) return { ok: true, action: "planned", dryRun: true, lines, warnings: [], refusals: [] };
      if (!options.yes && !(typeof options.confirm === "function" && await options.confirm(lines))) {
        throw new Refused([refusal("CANCELLED", "The move was cancelled.", "Run it again when you are ready.")]);
      }
      // 3. The journal first: from here on no server starts in the new folder. A question may have stood for hours, so
      // everything is asked again now, and the list of the old folder is made anew.
      const shown = folderList(ctx.oldInventory);
      state = runState.writeState(newRoot, { op: "move-world", phase: "copying", installRoot: newRoot, startedAt: new Date().toISOString(),
        from: oldRoot, fromEvejsVersion: ctx.oldFacts.evejsVersion, fromLuRelease: ctx.oldFacts.luStamp?.luRelease ?? null });
      at("copying");
      if (options.yes) for (const line of lines) log(line);
      const again = await checkBothFolders(ctx, options, { databases: false }); // the copy's databases are checked in full
      if (again.problems.length) throw new Refused(again.problems);
      before = folderList(ctx.oldInventory);
      if (listChanges(shown, before).length) log("The old folder was used after the first check. Its newest state is moved.");
      removeCopy(newRoot);
      teller.step("Copying the old world");
      const made = await deps.snapshot(oldRoot, { backupRoot: toAbs(newRoot, COPY_REL), label: "world move",
        deps: { buildInventory: () => ctx.picked.inventory, checkDiskSpace: () => ({ ok: true, refusals: [] }) } });
      if (!made.ok) throw new Refused(made.refusals);
      at("copied");
      const copyOf = (rel) => toAbs(path.join(made.backup.path, "data"), rel);
      const copyWorld = copyOf(ctx.oldInventory.worldDatabase);
      teller.step("Checking the copy");
      const found = [...await leaseProblems(oldRoot, ctx, copyWorld),
        ...await databaseProblems({ world: copyWorld, market: ctx.oldInventory.marketDatabase && copyOf(ctx.oldInventory.marketDatabase), steps: ctx.steps, codeRoot, full: true })];
      const moved = listChanges(before, listNow(ctx));
      if (moved.length) found.push(refusal("OLD_FOLDER_IN_USE", `Something wrote to the old folder during the copy (${moved.slice(0, 3).join(", ")}).`, "Stop everything that uses the old folder, then run the command again."));
      // A server that passed its own start check just before the journal stood shows by now.
      if (!untouchedStore(toAbs(newRoot, inventoryModule.WORLD_REL), codeRoot, true)) found.push(newWorldPlayed());
      found.push(...await runningProblems(oldRoot, newRoot, ctx));
      if (found.length) throw new Refused(found);
      at("copy-checked");

      // 4. Into place. Until this has finished every file of the new folder can still be put back (restore.js).
      const placed = { op: "move-world", phase: "placed", installRoot: newRoot, startedAt: state.startedAt, from: oldRoot,
        fromEvejsVersion: state.fromEvejsVersion, fromLuRelease: state.fromLuRelease, fromLevel: worldLevel.readWorldLevel(copyWorld).level,
        oldSaves: savesOf(made.backup.manifest) };
      teller.step("Putting it in place");
      const put = await deps.restore(newRoot, made.backup.path, { allowProgramMismatch: true, safetyBackup: false, putOnly: true, runLock: lock,
        continues: "move-world", afterRestore: placed, deps: { ...options.restoreDeps, checkWorldLevel: worldLevel.checkWorldLevel,
          buildInventory: deps.buildInventory, detectInstallShape: deps.detectInstallShape, checkServersStopped: deps.checkServersStopped, checkDiskSpace: deps.checkDiskSpace },
        simulateCrashAt: options.simulateCrashAt && ((step, info) => options.simulateCrashAt(`restore:${step}`, info)) });
      if (put.crashed) throw new SimulatedCrash("restore");
      if (!put.ok) {
        // restore.js put everything back and removed the journal, or left it for `recover` and says so.
        state = runState.readState(newRoot);
        if (!state) try { removeCopy(newRoot); } catch { /* the next run removes it */ }
        throw new Refused(put.refusals);
      }
      state = runState.readState(newRoot);
      at("placed");
      settlePlaced(newRoot, state);
      at("recorded");
    }

    teller.pause(); // migrate tells its own steps
    // 5. The world-data level. Its own backup, proof and way back are migrate's.
    log(`Raising the world data to level ${target} ...`);
    const raised = await deps.migrate(newRoot, { codeRoot, yes: true, log, env: options.env, platform: options.platform, deps: deps.updateDeps, runLock: lock, tellEveryMs: options.tellEveryMs,
      moveWorld: { from: oldRoot }, simulateCrashAt: options.simulateCrashAt && ((step) => options.simulateCrashAt(`migrate:${step}`)) });
    if (raised.crashed) throw new SimulatedCrash("migrate");
    state = runState.readState(newRoot);
    if (raised.ok && state) throw new Refused([{ code: "MOVE_FINISH_PENDING", nothingChanged: false,
      message: `The world is moved, but tidying up stopped. ${(raised.warnings || []).join(" ")}`, next: `Run the same command again: ${moveCommand(oldRoot)}` }]);
    if (!raised.ok) throw new Refused(raised.refusals.map((ref) => ({ ...ref, nothingChanged: false,
      message: `The old world is in place, but raising its world data failed: ${ref.message}`, next: `${ref.next} Do not use the old folder until the move is finished (no play, no server or market start, no backup with the LU tool): this move would then refuse, and you would have to move into another new folder. Then run the same command again: ${moveCommand(oldRoot)}` })));
    at("done");
    let late = [];
    try { late = listChanges(before, listNow(ctx)); } catch (error) { ctx.notes.push(`The old folder could not be looked at again: ${error.message}`); }
    if (late.length) ctx.notes.push(`Something wrote to the old folder after it was copied: ${late.slice(0, 3).join(", ")}. If you played there, that play is not in this folder. To bring it over: set up ANOTHER new, empty LU folder and move into that one. Do not delete this one if you played in it; the two cannot be joined.`);
    return { ok: true, action: "moved", warnings: raised.warnings || [], refusals: [], backup: raised.backup, migration: raised.migration,
      lines: ["Done: your world is in the new folder.", "Start the server and the game from the new folder.",
        "The old folder is unchanged. Never copy the save or the settings back into it.", ...ctx.notes.map((note) => `Note: ${note}`)] };
  } catch (error) {
    if (error instanceof SimulatedCrash) {
      return failed([refusal("CRASHED", `The move stopped (${error.message}).`, `Run it again: ${moveCommand(oldRoot)}`)], { crashed: true });
    }
    const refusals = error instanceof Refused ? error.refusals : [caught("MOVE_FAILED", error, `Solve this, then run the command again: ${moveCommand(oldRoot)}`)];
    // What stands on the disk decides: a step that threw may have written a later journal than the one kept here.
    if (state) state = runState.readState(newRoot);
    if (moveOf(state)?.phase === "copying" && state.op === "move-world") {
      try {
        removeCopy(newRoot);
        runState.clearState(newRoot);
      } catch (cleanup) {
        refusals.push({ code: "MOVE_CLEANUP_PENDING", nothingChanged: false, message: `The copy could not be removed: ${cleanup.message}`, next: "Run the command again; it removes the copy first." });
      }
    } else if (state?.op === "move-world") {
      // In place and checked; only the bookkeeping or the level is missing. The start guard refuses a world below the release's level.
      try { settlePlaced(newRoot, state); runState.clearState(newRoot); } catch { /* the next run finds the journal */ }
      for (const ref of refusals) ref.nothingChanged = false;
    } else if (state) {
      // A restore or migration of this move that could not finish: its journal stays, the same command finishes it.
      for (const ref of refusals) ref.nothingChanged = false;
    }
    return failed(refusals);
  } finally {
    teller.stop();
    if (view) await view.dispose();
    if (lock?.ok) lock.release();
  }
}

function lowDisk(room) {
  return refusal("LOW_DISK_COPY", `Not enough free space to look at the databases: ${sizeText(room.needed)} needed at ${room.at}, ${sizeText(room.free)} free.`, "Free space on that drive, then run the command again.");
}

// Who holds the old world, read from a copy that includes the newest -wal pages.
async function leaseProblems(oldRoot, ctx, copy) {
  const result = await ctx.deps.checkServersStopped(oldRoot, { env: ctx.env, readFile: () => copy });
  return result.refusals || [];
}

module.exports = { moveWorld, recoverMove, selectFiles, isInside, immutable, COPY_REL, RECORD_REL, SETTINGS, TREES };
