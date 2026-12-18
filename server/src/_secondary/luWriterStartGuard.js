"use strict";

// Filesystem-only writer admission. The early server boot guard is not enough:
// a process may stall before opening/claiming SQLite while restore swaps the DB.
// Call again under the SQLite writer lock at admission, never on steady writes.
const fs = require("node:fs");
const path = require("node:path");
const JOURNAL_REL = "_backup/lu-data/.lu-update-state.json";
const INSTALL_ROOT = path.resolve(__dirname, "../../..");

function failure(code, message, cause) {
  return Object.assign(new Error(message), { code, ...(cause ? { cause } : {}) });
}

function ancestors(directory) {
  const result = [];
  for (let at = path.resolve(directory);;) {
    result.push(at);
    const parent = path.dirname(at);
    if (parent === at) return result;
    at = parent;
  }
}

function canonicalDirectory(database) {
  let present = true;
  try {
    fs.lstatSync(database);
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
    present = false;
  }
  // A present dangling link is an unknown destination, not a new database.
  if (present) return path.dirname(fs.realpathSync.native(database));
  for (const directory of ancestors(path.dirname(database))) {
    try {
      fs.lstatSync(directory);
    } catch (error) {
      if (error.code === "ENOENT") continue;
      throw error;
    }
    // Do not skip a broken/restricted junction and silently lose its ancestry.
    return fs.realpathSync.native(directory);
  }
  throw new Error(`Cannot resolve a parent directory for ${database}`);
}

function assertLuWriterStartAllowed({ dbPath, installRoot = INSTALL_ROOT } = {}) {
  try {
    if (typeof dbPath !== "string" || !dbPath) throw new Error("The actual database path is required");
    const database = path.resolve(dbPath);
    const roots = [path.resolve(installRoot), ...ancestors(path.dirname(database)), ...ancestors(canonicalDirectory(database))];
    const checked = new Set();
    for (const root of roots) {
      const journal = path.join(root, JOURNAL_REL);
      const key = process.platform === "win32" ? journal.toLowerCase() : journal;
      if (checked.has(key)) continue;
      checked.add(key);
      try { fs.lstatSync(journal); }
      catch (error) { if (error.code === "ENOENT") continue; throw error; }
      throw failure("LU_UPDATE_IN_PROGRESS", `Refusing a SQLite writer while the LU update/restore journal exists at ${journal}. Finish recovery before starting writers; this admission changed nothing.`);
    }
    return true;
  } catch (error) {
    if (error.code === "LU_UPDATE_IN_PROGRESS") throw error;
    throw failure("LU_WRITER_START_UNREADABLE", `The LU update/restore journal could not be checked before SQLite writer admission: ${error.message}`, error);
  }
}

module.exports = { JOURNAL_REL, assertLuWriterStartAllowed };
