"use strict";

// The run state file of the LU update framework (b23 O3 P3; spec 4.6 "A state file lets the next
// run detect a power cut", section 7 server-start guard).
//
// `_backup/lu-data/.lu-update-state.json` exists exactly while a restore (P3) or an update (P5)
// is changing data. While it exists the server-start guard refuses to start, new backups and
// restores refuse, and `node tools/lu-update.js recover` finishes the interrupted run. The file
// sits in the default backup root, which the inventory leaves out, so it is never backed up or
// restored. Built-in modules only: the server-start guard loads this file.

const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { renameWithRetry } = require("./atomicFile");

const STATE_FILE = ".lu-update-state.json";
const STATE_FORMAT = 1;
const INSTALL_STAGE_PREFIX = ".lu-install-";

// A killed first install may still have a staging directory beside its destination.
// Report these folders without opening them, touching them or assuming the installer stopped.
function listInstallStaging(installRoot) {
  try {
    const parent = fs.realpathSync.native(path.dirname(path.resolve(installRoot)));
    return fs.readdirSync(parent, { withFileTypes: true })
      .filter((entry) => entry.isDirectory() && !entry.isSymbolicLink() && entry.name.startsWith(INSTALL_STAGE_PREFIX)
        && /^[a-zA-Z0-9]{6}$/.test(entry.name.slice(INSTALL_STAGE_PREFIX.length)))
      .map((entry) => path.join(parent, entry.name)).sort();
  } catch {
    return [];
  }
}

function statePath(installRoot) {
  return path.join(path.resolve(installRoot), "_backup", "lu-data", STATE_FILE);
}

/**
 * null when no run is unfinished. Otherwise the state object; a file that exists but cannot be
 * parsed returns { format: null, unreadable: true, error } (still an unfinished run).
 */
function readState(installRoot) {
  const file = statePath(installRoot);
  let text;
  try {
    text = fs.readFileSync(file, "utf8");
  } catch (error) {
    if (error.code === "ENOENT") return null;
    return { format: null, unreadable: true, error: error.message };
  }
  try {
    const value = JSON.parse(text);
    if (!value || typeof value !== "object") throw new Error("not an object");
    return value;
  } catch (error) {
    return { format: null, unreadable: true, error: error.message };
  }
}

/** Write atomically (temp file + rename), so a power cut leaves the old or the new state. */
function writeState(installRoot, state) {
  const file = statePath(installRoot);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const value = { format: STATE_FORMAT, host: os.hostname(), pid: process.pid, ...state, updatedAt: new Date().toISOString() };
  const tmp = `${file}.tmp-${process.pid}`;
  const fd = fs.openSync(tmp, "w");
  try {
    fs.writeSync(fd, `${JSON.stringify(value, null, 2)}\n`);
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
  renameWithRetry(tmp, file);
  return value;
}

// The recover command, in a form that exists right now (real-machine test 14 Nov: an update cut
// off before tools/lu-update.js was in a first-time install named a command the install did not
// have). The install's own tool when it has one; the release folder's tool with --install when the
// state names a release folder that has one; else the --install form, from the release folder.
const TOOL_MODULES = Object.freeze([
  "atomicFile.js", "backup.js", "continuityAudit.js", "firstStart.js", "fullTree.js", "guard.js", "inventory.js",
  "marketProgram.js", "migrationTransaction.js", "moonPack.js", "restore.js", "sharedWorldConversion.js", "stamp.js",
  "startupReadiness.js", "state.js", "storeFence.js", "storeJob.js", "update.js", "updateCli.js", "worldContract.js",
  "worldLevel.js", "worldReadiness.js", "worldUpgrade.js",
]);

// The world move (moveWorld.js) a run belongs to: its own journal, or the restore / migration it runs. Else null.
function moveOf(state) {
  if (!state) return null;
  if (state.op === "move-world") return state;
  if (state.afterRestore && state.afterRestore.op === "move-world") return state.afterRestore;
  return state.moveWorld || null;
}
const moveCommand = (from) => `node tools/lu-update.js move-world --from "${from}"`;

/** What an unfinished run is called in a message, at the start of a sentence. */
function runName(state) {
  if (moveOf(state)) return "The move of your LU world into this folder";
  return state.unreadable ? "An LU restore or update" : `An LU ${state.op || "restore or update"}`;
}

function recoverHint(installRoot, state = null) {
  const root = path.resolve(installRoot);
  // A move is finished by the same command again; it recovers its open step itself.
  const move = moveOf(state);
  if (move) return `Run '${moveCommand(move.from)}' again in ${root}`;
  const tool = (dir) => path.join(dir, "tools", "lu-update.js");
  // The tool with every module its commands load (an update writes these before anything else).
  const complete = (dir) => fs.existsSync(tool(dir)) &&
    fs.existsSync(path.join(dir, "server/src/gameStore/sharedSaveSwap.js")) &&
    TOOL_MODULES.every((name) => fs.existsSync(path.join(dir, "tools", "lu-update", name)));
  const forms = [];
  if (complete(root)) forms.push(`'node tools/lu-update.js recover' in ${root}`);
  const pkg = state && typeof state.packageRoot === "string" ? path.resolve(state.packageRoot) : null;
  if (pkg && pkg !== root && complete(pkg)) forms.push(`from the release folder: 'node "${tool(pkg)}" recover --install "${root}"'`);
  // While an update is still writing files, the install's own tool may be half old, half new:
  // name the release folder's tool first then.
  if (forms.length === 2 && state && state.op === "update" && state.phase === "applying") forms.reverse();
  if (!forms.length) forms.push(`'node tools/lu-update.js recover --install "${root}"' from the folder of the LU release you updated from`);
  return `Run ${forms.join(", or ")}`;
}

function clearState(installRoot) {
  fs.rmSync(statePath(installRoot), { force: true });
}

module.exports = { STATE_FILE, STATE_FORMAT, INSTALL_STAGE_PREFIX, listInstallStaging, statePath, readState, writeState, clearState, recoverHint, moveOf, moveCommand, runName };
