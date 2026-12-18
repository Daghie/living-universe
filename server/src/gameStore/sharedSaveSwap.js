// SPDX-License-Identifier: AGPL-3.0-only

"use strict";

const fs = require("node:fs");
const path = require("node:path");
const { createHash, randomUUID } = require("node:crypto");

const DATABASE_NAME = "gamestore.sqlite";
const MARKER_NAME = "gamestore.setup-swap.json";
const LOCK_NAME = "gamestore.setup-lock.sqlite";
const SUFFIXES = ["", "-wal", "-shm", "-journal"];
// The Setup swap keeps its backup beside the save: a legacy conversion uses "-pre-shared-schema",
// the schema-35 rebuild uses "-pre-schema-<version>"; uniquePath may append "-<n>".
const backupName = /^backup-\d{4}-\d{2}-\d{2}-pre-(?:shared-schema|schema-\d+)(?:-\d+)?$/;
const stagedName = /^gamestore\.shared(?:-\d+|-[a-f0-9-]{36})?\.sqlite$/;

function isSetupLockPath(relative) {
  const filename = path.posix.normalize(relative.replaceAll("\\", "/")).toLowerCase();
  return SUFFIXES.some(suffix => filename === `_local/gamestore/${LOCK_NAME}${suffix}`);
}

function nativeLuInstallForGame(file) {
  if (path.basename(file) !== DATABASE_NAME) return null;
  const store = path.dirname(file);
  let actual = store;
  try { actual = fs.realpathSync.native(store); }
  catch (error) { if (error.code !== "ENOENT") throw error; }
  const install = path.resolve(actual, "../..");
  if (path.relative(path.join(install, "_local", "gameStore"), actual) !== "" ||
      !fs.statSync(install, { throwIfNoEntry: false })?.isDirectory()) return null;
  return install;
}

function assertNoInterruptedLuUpdate(install) {
  if (!install) return;
  const { readState, recoverHint } = require("../../../tools/lu-update/state");
  const state = readState(install);
  if (state) {
    throw Object.assign(new Error(`An earlier LU ${state.op || "restore or update"} did not finish. ${recoverHint(install, state)} before using this save.`),
      { code: "RUN_UNFINISHED" });
  }
}

function acquireNativeLuSaveLock(install, command) {
  const { acquireRunLock } = require("../../../tools/lu-update/backup");
  const lock = acquireRunLock(install, { command });
  if (!lock.ok) {
    const [refusal] = lock.refusals;
    throw Object.assign(new Error(`${refusal.message} ${refusal.next}`), { code: refusal.code });
  }
  return lock;
}

function stat(file) {
  return fs.lstatSync(file, { bigint: true, throwIfNoEntry: false });
}

function markerPath(file) {
  return path.join(path.dirname(file), MARKER_NAME);
}

function pendingSaveSwap(file) {
  if (path.basename(file) !== DATABASE_NAME) return null;
  if (stat(markerPath(file))) return "marked";
  if (stat(file)) return null;
  const root = path.dirname(file);
  if (!stat(root)) return null;
  const names = fs.readdirSync(root);
  if (names.some(name => stagedName.test(name)) && names.some(name => backupName.test(name))) return "unmarked";
  return null;
}

function refused(reason) {
  return Object.assign(new Error(`Interrupted Setup save upgrade: ${reason}. Keep the staged files, original backup and sidecars together.`),
    { code: "GAMESTORE_PENDING_SAVE_SWAP" });
}

function exactFile(file) {
  const before = stat(file);
  if (!before) return null;
  if (!before.isFile()) throw refused(`unexpected file type at ${file}`);
  const sha = createHash("sha256");
  const buffer = Buffer.allocUnsafe(1024 * 1024);
  const fd = fs.openSync(file, "r");
  try {
    let read;
    while ((read = fs.readSync(fd, buffer, 0, buffer.length, null)) !== 0) sha.update(buffer.subarray(0, read));
  } finally { fs.closeSync(fd); }
  const after = stat(file);
  if (!sameInode(before, after) || before.size !== after.size || before.mtimeNs !== after.mtimeNs) {
    throw refused(`file changed while verifying ${file}`);
  }
  return { size: Number(before.size), sha256: sha.digest("hex"), stat: before };
}

function sameInode(a, b) {
  return Boolean(a && b && a.ino !== 0n && a.dev === b.dev && a.ino === b.ino);
}

function matches(actual, expected) {
  return Boolean(actual && expected && actual.size === expected.size && actual.sha256 === expected.sha256);
}

function validProof(proof) {
  return proof && Number.isSafeInteger(proof.size) && proof.size >= 0 &&
    typeof proof.sha256 === "string" && /^[a-f0-9]{64}$/.test(proof.sha256);
}

function readSaveSwap(file) {
  const marker = markerPath(file);
  const entry = stat(marker);
  if (!entry?.isFile() || entry.size > 64n * 1024n) throw refused("the recovery marker is not a small regular file");
  let state;
  try { state = JSON.parse(fs.readFileSync(marker, "utf8")); }
  catch { throw refused("the recovery marker is unreadable"); }
  if (state?.format !== 1 || typeof state.backup !== "string" || !backupName.test(state.backup) ||
      typeof state.staged !== "string" || !stagedName.test(state.staged) || !validProof(state.converted) ||
      !state.original || Array.isArray(state.original) || !validProof(state.original[""]) ||
      !Object.entries(state.original).every(([suffix, proof]) => SUFFIXES.includes(suffix) && validProof(proof))) {
    throw refused("the recovery marker has invalid paths or file proofs");
  }
  return state;
}

async function withSaveSwapLock(file, operation) {
  const lock = path.join(path.dirname(file), LOCK_NAME);
  const existing = stat(lock);
  if ((existing && (!existing.isFile() || existing.size !== 0n)) || SUFFIXES.slice(1).some(suffix => stat(lock + suffix))) {
    throw refused("the Setup lock path has an unexpected file or sidecar");
  }
  // Use SQLite only for the OS lock on a dedicated empty file. Never unlink
  // its inode. A memory journal leaves no lock sidecars after a hard stop.
  // Closing or killing the owner releases SQLite's lock.
  const Database = require("better-sqlite3");
  const db = new Database(lock, { timeout: 0 });
  try {
    try {
      if (db.pragma("journal_mode = MEMORY", { simple: true }) !== "memory") throw refused("the Setup lock could not open without sidecars");
      db.exec("BEGIN IMMEDIATE");
    }
    catch (error) {
      if (error.code === "SQLITE_BUSY" || error.code === "SQLITE_LOCKED") throw refused("another Setup owns the save upgrade lock");
      throw error;
    }
    return await operation();
  } finally { db.close(); }
}

function syncDirectory(directory) {
  // Node does not expose a flushable directory handle on Windows.
  if (process.platform === "win32") return;
  const fd = fs.openSync(directory, "r");
  try { fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
}

function beginSaveSwap(file, staged, backup) {
  const root = path.dirname(file);
  if (path.basename(file) !== DATABASE_NAME || path.dirname(staged) !== root || !stagedName.test(path.basename(staged)) ||
      path.dirname(backup) !== root || !backupName.test(path.basename(backup))) throw refused("invalid Setup paths");
  const original = {};
  for (const suffix of SUFFIXES) {
    const proof = exactFile(file + suffix);
    if (proof) original[suffix] = { size: proof.size, sha256: proof.sha256 };
  }
  const converted = exactFile(staged);
  if (!original[""] || !converted) throw refused("a required database is missing before publication");
  const state = { format: 1, backup: path.basename(backup), staged: path.basename(staged), original,
    converted: { size: converted.size, sha256: converted.sha256 } };
  fs.mkdirSync(backup);
  const marker = markerPath(file);
  const temp = marker + "." + randomUUID();
  const fd = fs.openSync(temp, "wx");
  try {
    try { fs.writeFileSync(fd, JSON.stringify(state) + "\n"); fs.fsyncSync(fd); }
    finally { fs.closeSync(fd); }
    fs.linkSync(temp, marker);
    syncDirectory(root);
  } finally { fs.unlinkSync(temp); }
}

function finishSaveSwap(file, validateConverted) {
  const state = readSaveSwap(file);
  const root = path.dirname(file);
  const backup = path.join(root, state.backup);
  const staged = path.join(root, state.staged);
  const originals = new Set(Object.keys(state.original).map(suffix => DATABASE_NAME + suffix));
  if (!stat(backup)?.isDirectory() || fs.readdirSync(backup).some(name => !originals.has(name))) {
    throw refused("the backup directory is absent, redirected or contains unexpected files");
  }
  if (SUFFIXES.slice(1).some(suffix => stat(staged + suffix))) throw refused("unexpected sidecar beside the staged database");
  const stagedFile = exactFile(staged);
  const active = exactFile(file);
  const published = matches(active, state.converted);
  if (stagedFile ? !matches(stagedFile, state.converted) : !published) throw refused("the staged converted database does not match its proof");
  if (published && stagedFile && !sameInode(active.stat, stagedFile.stat)) throw refused("the installed and staged databases are different files");

  const moves = [];
  for (const suffix of SUFFIXES) {
    const from = file + suffix;
    const to = path.join(backup, DATABASE_NAME + suffix);
    const live = suffix ? exactFile(from) : published ? null : active;
    const saved = exactFile(to);
    const expected = state.original[suffix];
    if (!expected && !live && !saved) continue;
    if ((live && (!matches(live, expected) || published)) || (saved && !matches(saved, expected)) ||
        (!live && !saved) || (live && saved && !sameInode(live.stat, saved.stat))) {
      throw refused(`cannot prove the original ${DATABASE_NAME + suffix}`);
    }
    if (live) moves.push({ from, to, linked: Boolean(saved) });
  }
  validateConverted(published ? file : staged);
  // Every file is proven before any mutation. Hard links never replace an
  // existing destination and make a stop between link/unlink recoverable.
  for (const { from, to, linked } of moves) {
    if (!linked) fs.linkSync(from, to);
    syncDirectory(backup);
    fs.unlinkSync(from);
  }
  if (!published) fs.linkSync(staged, file);
  syncDirectory(root);
  if (stagedFile) fs.unlinkSync(staged);
  syncDirectory(root);
  fs.unlinkSync(markerPath(file));
  syncDirectory(root);
  return backup;
}

module.exports = { acquireNativeLuSaveLock, assertNoInterruptedLuUpdate, beginSaveSwap, finishSaveSwap, isSetupLockPath,
  nativeLuInstallForGame, pendingSaveSwap, readSaveSwap, refused, withSaveSwapLock };
