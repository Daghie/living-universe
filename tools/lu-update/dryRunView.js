"use strict";

// UPD-DRYRUN-QUIET: opening a SQLite file, even read-only, creates or rewrites its -wal/-shm files.
// A dry run therefore never opens a database in the target folder: it reads a private copy of the
// file (and of its -wal, which holds the newest saves) from a folder OUTSIDE the target.
//   createDryRunView(root, { backupRoot }) -> { prepare, read, dir, room, statfs, freeBytes, dispose }
//   sweepLeftovers(root) -> report lines for private copies an earlier, interrupted dry run left.
// prepare() checks the free space BEFORE it copies; too little room is an answer ({ ok: false }),
// not an error. The copies go away on success, on an error and on Ctrl-C; what a killed process
// could not remove is found at the next start by its name AND its owner mark.

const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const MARKER = ".lu-dry-run-owner.json";
const TOOL = "lu-update dry run";
const MARGIN_BYTES = 4 * 1024 * 1024; // the -shm files SQLite makes beside the copies, and the marker
const SIGNAL_EXIT = { SIGHUP: 129, SIGINT: 130, SIGBREAK: 131, SIGTERM: 143 };
const mine = new Set(); // folders this process holds right now

const prefixOf = (base) => `.lu-dry-run-${path.basename(base)}-`;

function isNoRoom(error) {
  return Boolean(error) && (["ENOSPC", "EDQUOT"].includes(error.code) || error.errcode === 13 ||
    /ENOSPC|EDQUOT|database or disk is full|no space left/i.test(String(error.refusal ? error.refusal.message : error.message)));
}

function nearestExisting(file) {
  let current = path.resolve(file);
  while (!fs.existsSync(current) && path.dirname(current) !== current) current = path.dirname(current);
  return current;
}

const freeOf = (stats) => Number(stats.bavail) * Number(stats.bsize);

// Size and modification time of a store and its -wal: the same before and after a copy, or the two
// copied files may not belong together.
function stampOf(source) {
  return ["", "-wal"].map((suffix) => {
    try {
      const st = fs.statSync(source + suffix, { bigint: true });
      return `${st.size}:${st.mtimeNs}`;
    } catch (error) {
      if (error.code === "ENOENT") return "none";
      throw error;
    }
  }).join("|");
}

function createDryRunView(root, { backupRoot } = {}) {
  const base = path.resolve(root);
  const copies = new Map();
  let folder = null;

  // Free space as it was before the first copy: the real run makes no such copies, so its disk
  // check and the printed free space must not count them.
  const before = new Map();
  for (const at of [base, backupRoot]) {
    if (!at) continue;
    try {
      const existing = nearestExisting(at);
      const dev = fs.statSync(existing).dev;
      if (!before.has(dev)) before.set(dev, fs.statfsSync(existing));
    } catch { /* unknown: measured later */ }
  }
  const statfs = (at) => before.get(fs.statSync(at).dev) || fs.statfsSync(at);
  const freeBytes = (at) => freeOf(statfs(nearestExisting(at)));

  // Beside the install first (same drive: a reflink where the file system has one, and no large copy
  // into a RAM-backed temp folder); the system temp folder when that place cannot be written.
  function parent() {
    const beside = path.dirname(base);
    if (beside === base) return os.tmpdir();
    try {
      fs.accessSync(beside, fs.constants.W_OK);
      return beside;
    } catch {
      return os.tmpdir();
    }
  }

  function dir() {
    if (folder) return folder;
    let made;
    try {
      made = fs.mkdtempSync(path.join(parent(), prefixOf(base)));
    } catch (error) {
      if (isNoRoom(error)) throw error;
      made = fs.mkdtempSync(path.join(os.tmpdir(), prefixOf(base)));
    }
    folder = made;
    mine.add(made);
    fs.writeFileSync(path.join(made, MARKER), JSON.stringify({ tool: TOOL, install: base, pid: process.pid, host: os.hostname() }));
    return folder;
  }

  // Is there room for `bytes` more where the private copies go?
  function room(bytes) {
    const at = folder || parent();
    const free = freeOf(fs.statfsSync(at));
    const needed = bytes + MARGIN_BYTES;
    return { ok: free >= needed, at: path.dirname(folder || path.join(at, "x")), free, needed };
  }

  function targetOf(source) {
    const rel = path.relative(base, source);
    const outside = rel.startsWith("..") || path.isAbsolute(rel);
    return outside ? path.join(dir(), "outside", String(copies.size), path.basename(source)) : path.join(dir(), "data", rel);
  }

  async function copy(source) {
    const target = targetOf(source);
    const rel = path.relative(base, source);
    const stamp = stampOf(source);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    try {
      // Asynchronous, so a Ctrl-C during a large copy is handled at once.
      for (const suffix of ["", "-wal"]) {
        if (fs.existsSync(source + suffix)) await fs.promises.copyFile(source + suffix, target + suffix, fs.constants.COPYFILE_FICLONE);
      }
    } catch (error) {
      if (isNoRoom(error)) throw error;
      throw Object.assign(new Error(`The dry run could not make its private copy of ${rel} (${error.message}).`), { code: "DRY_RUN_COPY_FAILED" });
    }
    if (stampOf(source) !== stamp) {
      throw Object.assign(new Error(`${rel} changed while the dry run copied it: something is still writing to the install.`),
        { code: "DRY_RUN_STORE_CHANGED" });
    }
    copies.set(source, target);
  }

  // Copy every database the run will read. Too little room: nothing is kept, { ok: false, ... }.
  async function prepare(files) {
    const sources = [...new Set(files.filter(Boolean).map((file) => path.resolve(file)))].filter((file) => fs.existsSync(file));
    let bytes = 0;
    for (const source of sources) {
      for (const suffix of ["", "-wal"]) {
        if (fs.existsSync(source + suffix)) bytes += fs.statSync(source + suffix).size;
      }
    }
    const space = room(bytes);
    if (!space.ok) return space;
    try {
      for (const source of sources) await copy(source);
    } catch (error) {
      if (!isNoRoom(error)) throw error;
      cleanup();
      return { ...space, ok: false };
    }
    return space;
  }

  // The private copy of a prepared database; a missing source maps to a missing private path.
  function read(file) {
    const source = path.resolve(file);
    const known = copies.get(source);
    if (known) return known;
    if (fs.existsSync(source)) throw new Error(`The dry run has no private copy of ${path.relative(base, source)}.`);
    return targetOf(source);
  }

  function cleanup() {
    if (folder) {
      fs.rmSync(folder, { recursive: true, force: true, maxRetries: 3 });
      mine.delete(folder);
    }
    folder = null;
    copies.clear();
  }

  const handlers = Object.keys(SIGNAL_EXIT).map((signal) => [signal, () => {
    try { cleanup(); } catch { /* the next start removes it */ }
    process.exit(SIGNAL_EXIT[signal]);
  }]);
  const atExit = () => { try { cleanup(); } catch { /* the next start removes it */ } };
  for (const [signal, handler] of handlers) process.on(signal, handler);
  process.on("exit", atExit);

  async function dispose() {
    // A signal that arrived during synchronous work is delivered before the handlers go away.
    await new Promise((resolve) => setImmediate(resolve));
    try {
      cleanup();
    } finally {
      for (const [signal, handler] of handlers) process.removeListener(signal, handler);
      process.removeListener("exit", atExit);
    }
  }

  return { prepare, read, dir, room, statfs, freeBytes, dispose };
}

function alive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error.code === "EPERM";
  }
}

// Private copies of an earlier dry run of THIS install. A folder is removed only when its name has
// the dry run's pattern AND it holds the dry run's own mark for this install AND that process is
// gone; any other folder of that name is only named. Returns report lines; never throws.
function sweepLeftovers(root) {
  const base = path.resolve(root);
  const prefix = prefixOf(base);
  const removed = [], kept = [];
  for (const parent of new Set([path.dirname(base), os.tmpdir()])) {
    let names = [];
    try { names = fs.readdirSync(parent); } catch { continue; }
    for (const name of names) {
      if (!name.startsWith(prefix) || !/^[A-Za-z0-9]{6}$/.test(name.slice(prefix.length))) continue;
      const full = path.join(parent, name);
      if (mine.has(full)) continue;
      let mark = null;
      try {
        if (!fs.lstatSync(full).isDirectory()) continue;
        mark = JSON.parse(fs.readFileSync(path.join(full, MARKER), "utf8"));
      } catch { /* no readable mark */ }
      if (mark && mark.tool === TOOL && mark.install !== base) continue; // another install's
      const ours = Boolean(mark && mark.tool === TOOL && mark.host === os.hostname() && Number.isInteger(mark.pid) && mark.pid > 0);
      if (ours && (mark.pid === process.pid || !alive(mark.pid))) {
        try {
          fs.rmSync(full, { recursive: true, force: true, maxRetries: 3 });
          removed.push(full);
          continue;
        } catch { /* named below */ }
      }
      kept.push(full);
    }
  }
  return [
    ...removed.map((full) => `  Note: removed the private copies an earlier, interrupted dry run left in ${full}.`),
    ...kept.map((full) => `  Note: ${full} looks like a dry run's private copy and was left in place (its dry run may still be running). ` +
      "Delete it yourself if no dry run is running."),
  ];
}

module.exports = { createDryRunView, sweepLeftovers, isNoRoom };
