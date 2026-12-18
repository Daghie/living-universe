"use strict";

// Piece F of the <= 5 min update framework (DESIGN-update-5min-20261215.md sec 2.1, sec 2.3 row
// 13, sec 3 row F, sec 1.3 step 4b, INTERFACE RULING R1/R2 15 Dec): prebuilt server packages. A
// release package may carry its `node_modules` trees ready-made in `prebuilt/node_modules/<dir>/`,
// bound to the release by the shared manifest `prebuilt/manifest.json` (schema "lu-prebuilt.v1";
// this module owns the `nodeModules` entries, piece G owns `market`). An update whose packages
// changed then installs them from the package in seconds, offline - instead of `npm ci` (network,
// minutes) - and every installed file is re-read and compared against the manifest afterwards:
// a stronger check than npm's, which verifies the download tarball, never the extracted files.
//
// matchPrebuiltModules: is this package's prebuilt set usable on THIS install? Nothing is
// written; the whole package is proven self-consistent first: platform/arch/Node ABI of the
// running process, every lockfile sha256, and the complete per-file list against the actual
// prebuilt folder (no missing file, no extra file, no wrong bytes). No match -> the caller
// takes today's full path with npm ci and the reason is printed.
//
// installPrebuiltModules(ctx): the hook fastUpdate.js (piece A) calls at its step 4b, until then
// tested against a stub flow. It moves the old `node_modules` aside into the run's backup folder
// and appends the same `modulesAside` journal entries the full path writes, so recover,
// undo-update and auto-rollback restore the old tree by rename unchanged; then it copies the
// prebuilt tree in, re-reads every installed file and compares it to the manifest, and checks
// the installed file set for extras. Any failure puts the old tree back by rename and refuses;
// a crash leaves the journal, which the existing recover finishes.
//
// No store is opened, no world or market file is touched: everything here is program-side.

const crypto = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");

const MANIFEST_REL = "prebuilt/manifest.json";
const PREBUILT_MODULES_REL = "prebuilt/node_modules";
const SCHEMA = "lu-prebuilt.v1";
// The two `node_modules` locations of an install (update.js NODE_MODULE_DIRS).
const NODE_MODULE_DIRS = Object.freeze(["", "server"]);
// Old trees wait inside the run's backup folder under modules/, as the full path keeps them
// (update.js MODULES_DIR), until confirm-update removes them or undo-update renames them back.
const MODULES_DIR = "modules";

class SimulatedCrash extends Error {}

function toAbs(root, rel) {
  return path.resolve(root, rel);
}

function norm(rel) {
  return String(rel).replace(/\\/g, "/");
}

function sizeText(bytes) {
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function sha256File(file) {
  return require("./fileHash").sha256FileStream(file);
}

function refusal(code, message, next, details) {
  const out = { code, message, next };
  if (details !== undefined) out.details = details;
  return out;
}

function refused(ref, extra = {}) {
  // `message` at the top level is what A (hook.message) and G (result.message) read: RULING 3.
  return { ok: false, nothingChanged: true, warnings: [], message: ref.message, ...extra, refusals: [ref] };
}

// Mirrors update.js: Windows antivirus and indexers hold files open briefly.
function renameRetry(from, to) {
  for (let attempt = 0; ; attempt += 1) {
    try {
      fs.renameSync(from, to);
      return;
    } catch (error) {
      if (attempt >= 4 || !["EPERM", "EBUSY", "EACCES"].includes(error.code)) throw error;
      const until = Date.now() + 250;
      while (Date.now() < until) { /* short wait */ }
    }
  }
}

/** Every regular file below root, as forward-slash paths relative to it, plus symlinks found.
 *  pruneTop: top-level names never descended into (the package layout nests the server tree
 *  inside the root tree's folder prebuilt/node_modules/, so each entry's folder walk must skip
 *  the sibling module directories that belong to their own manifest entries). */
function walkFiles(root, rel = "", pruneTop = []) {
  const files = [];
  const symlinks = [];
  const stack = [rel];
  while (stack.length) {
    const dir = stack.pop();
    let names;
    try {
      names = fs.readdirSync(dir ? toAbs(root, dir) : root);
    } catch (error) {
      if (error.code === "ENOENT") continue;
      throw error;
    }
    for (const name of names) {
      const r = dir ? `${dir}/${name}` : name;
      if (!dir && pruneTop.includes(name)) continue;
      const st = fs.lstatSync(toAbs(root, r));
      if (st.isSymbolicLink()) symlinks.push(r);
      else if (st.isDirectory()) stack.push(r);
      else if (st.isFile()) files.push(norm(r));
    }
  }
  return { files: files.sort(), symlinks: symlinks.sort() };
}

/** The other node_modules locations, whose trees sit beside this entry's files in the package. */
function siblingModuleDirs(dir) {
  return NODE_MODULE_DIRS.filter((d) => d && d !== dir);
}

function lockRel(dir) {
  return dir ? `${dir}/package-lock.json` : "package-lock.json";
}

function readManifest(packageRoot) {
  const file = toAbs(packageRoot, MANIFEST_REL);
  if (!fs.existsSync(file)) return { ok: false, code: "PREBUILT_MANIFEST_MISSING", reason: "the package carries no prebuilt manifest" };
  let manifest;
  try {
    manifest = JSON.parse(fs.readFileSync(file, "utf8"));
  } catch (error) {
    return { ok: false, code: "PREBUILT_MANIFEST_BAD", reason: `the prebuilt manifest cannot be read (${error.message})` };
  }
  if (!manifest || typeof manifest !== "object" || Array.isArray(manifest) || manifest.schema !== SCHEMA) {
    return { ok: false, code: "PREBUILT_MANIFEST_BAD", reason: `the prebuilt manifest is not schema ${SCHEMA}` };
  }
  if (!Array.isArray(manifest.nodeModules)) {
    return { ok: false, code: "PREBUILT_MANIFEST_BAD", reason: "the prebuilt manifest has no nodeModules list" };
  }
  for (const entry of manifest.nodeModules) {
    if (!entry || typeof entry !== "object" || !NODE_MODULE_DIRS.includes(entry.dir)) {
      return { ok: false, code: "PREBUILT_MANIFEST_BAD", reason: `the prebuilt manifest lists an unknown node_modules directory: ${entry && entry.dir}` };
    }
  }
  return { ok: true, manifest };
}

/**
 * Prove one manifest entry against the package's actual prebuilt folder before anything is
 * written: every listed file exists with the listed size/sha256/mode, and the folder holds no
 * file the manifest does not list. Returns [] or the problems found.
 */
function validateEntryFolder(entry, sourceDir, label) {
  if (!Array.isArray(entry.files) || entry.files.length === 0) return [`the prebuilt ${label} manifest lists no files`];
  const problems = [];
  const listed = new Map();
  for (const f of entry.files) {
    if (!f || typeof f.path !== "string") { problems.push(`the prebuilt ${label} manifest lists a file without a path`); continue; }
    const rel = norm(f.path);
    if (!rel || rel.startsWith("/") || rel.split("/").includes("..") || rel.includes("\0")) {
      problems.push(`the prebuilt ${label} manifest lists an unsafe path: ${f.path}`);
      continue;
    }
    if (listed.has(rel)) problems.push(`the prebuilt ${label} manifest lists ${rel} twice`);
    listed.set(rel, f);
  }
  if (!fs.existsSync(sourceDir)) return [...problems, `the package's prebuilt ${label} folder is missing`];
  const walk = walkFiles(sourceDir, "", siblingModuleDirs(entry.dir));
  for (const s of walk.symlinks) problems.push(`the package's prebuilt ${label} folder contains a symlink: ${s}`);
  for (const rel of walk.files) {
    if (!listed.has(rel)) problems.push(`the package's prebuilt ${label} folder has a file the manifest does not list: ${rel}`); // F7: unlisted file
  }
  for (const [rel, f] of listed) {
    const file = toAbs(sourceDir, rel);
    let st;
    try {
      st = fs.statSync(file);
    } catch {
      problems.push(`the package's prebuilt ${label} folder is missing the listed file: ${rel}`); // F7: listed file missing
      continue;
    }
    if (st.size !== f.size) problems.push(`the prebuilt ${label} file ${rel} does not match the manifest (size)`);
    else if (sha256File(file) !== String(f.sha256 || "").toLowerCase()) problems.push(`the prebuilt ${label} file ${rel} does not match the manifest`);
    if ((st.mode & 0o777) !== f.mode) problems.push(`the prebuilt ${label} file ${rel} has a different mode than the manifest lists`);
  }
  return problems;
}

function noMatch(reason) {
  return { ok: false, code: "PREBUILT_NO_MATCH", reason, message: reason };
}

/**
 * May this install take the fast path for its server packages? { installRoot, packageRoot }.
 * Returns { ok: true, entries, filesTotal, bytesTotal } - entries carry sourceDir - or
 * { ok: false, code, reason } with a reason that reads inside "Update class: full, because ...".
 * The install side of the match is the running process itself (platform, arch, Node ABI);
 * nothing on the install disk is read.
 */
function matchPrebuiltModules({ installRoot, packageRoot }) {
  void installRoot;
  const read = readManifest(packageRoot);
  if (!read.ok) return { ok: false, code: read.code, reason: read.reason, message: read.reason };
  const manifest = read.manifest;
  const platform = process.platform;
  const arch = process.arch;
  const abi = String(process.versions.modules);
  const problems = [];
  const entries = [];
  for (const dir of NODE_MODULE_DIRS) {
    const packageJsonRel = dir ? `${dir}/package.json` : "package.json";
    if (!fs.existsSync(toAbs(packageRoot, packageJsonRel))) continue;
    // The manifest may carry one entry per target (piece G merges per dir/platform/arch): take
    // the one for this platform and arch, else the first for the dir so the refusal names it.
    const forDir = manifest.nodeModules.filter((e) => e.dir === dir);
    const entry = forDir.find((e) => String(e.platform) === platform && String(e.arch) === arch) || forDir[0];
    if (!entry) {
      problems.push(`the package has no prebuilt set for the ${dir || "root"} packages`);
      continue;
    }
    if (String(entry.platform) !== platform || String(entry.arch) !== arch || String(entry.nodeAbi) !== abi) {
      // F2: a prebuilt tree built for another OS, CPU or Node ABI must never be installed.
      problems.push(`the prebuilt ${dir || "root"} packages were built for ${entry.platform}/${entry.arch} Node ABI ${entry.nodeAbi}, this install is ${platform}/${arch} Node ABI ${abi}`);
      continue;
    }
    const lockFile = toAbs(packageRoot, lockRel(dir));
    if (!fs.existsSync(lockFile)) {
      problems.push(`the package's ${lockRel(dir)} is missing, so its prebuilt tree cannot be bound to it`);
      continue;
    }
    // F1: the prebuilt tree must be built from exactly this release's lockfile.
    if (String(entry.lockSha256 || "").toLowerCase() !== sha256File(lockFile)) {
      problems.push(`the prebuilt ${dir || "root"} tree was built from a different ${lockRel(dir)}`);
      continue;
    }
    // F7: the manifest must describe the actual folder, completely, before anything is written.
    const folderProblems = validateEntryFolder(entry, toAbs(packageRoot, `${PREBUILT_MODULES_REL}/${dir}`), dir || "root");
    if (folderProblems.length) {
      problems.push(...folderProblems);
      continue;
    }
    entries.push({
      dir,
      platform,
      arch,
      nodeAbi: abi,
      lockSha256: String(entry.lockSha256).toLowerCase(),
      files: entry.files,
      sourceDir: toAbs(packageRoot, `${PREBUILT_MODULES_REL}/${dir}`),
    });
  }
  if (problems.length) return noMatch(problems.join("; "));
  if (!entries.length) return noMatch("the package has no server packages to install");
  const filesTotal = entries.reduce((sum, e) => sum + e.files.length, 0);
  const bytesTotal = entries.reduce((sum, e) => sum + e.files.reduce((s, f) => s + (f.size || 0), 0), 0);
  // RULING 3 (one shape, A's fastUpdate.js header is canonical): { ok, entry, message } on top of
  // the entries list. `entry` is what A stores and hands back to installPrebuiltModules; a failed
  // match carries its text as `message` (and `reason`, which this file's rows and older callers read).
  return { ok: true, entries, filesTotal, bytesTotal, entry: { entries, filesTotal, bytesTotal }, message: `${filesTotal} prebuilt files match this install` };
}

/** Rename every journaled aside entry back (reverse order), remove journaled created entries.
 *  Same order as update.js's rollback: an aside that is gone is "already back" and the tree at
 *  dest is left alone; dest is only removed when its aside is there to take its place. Never
 *  throws: returns the entries that could not be put back (their old tree stays in the aside). */
function putBackAside(journal, installRoot) {
  const failed = [];
  for (const m of [...journal].reverse()) {
    const dest = m.dir ? toAbs(installRoot, `${m.dir}/node_modules`) : toAbs(installRoot, "node_modules");
    try {
      if (m.created) {
        fs.rmSync(dest, { recursive: true, force: true });
        continue;
      }
      if (!m.aside || !fs.existsSync(m.aside)) continue; // already back
      fs.rmSync(dest, { recursive: true, force: true });
      fs.mkdirSync(path.dirname(dest), { recursive: true });
      renameRetry(m.aside, dest);
    } catch (error) {
      failed.push({ dir: m.dir, aside: m.aside, error: error.message });
    }
  }
  return failed;
}

/** Re-read what landed in dest and compare it to the manifest: bytes, size, mode, exact set. */
function verifyInstalledTree(entry, dest, label) {
  const problems = [];
  const listed = new Map(entry.files.map((f) => [norm(f.path), f]));
  const walk = walkFiles(dest);
  for (const s of walk.symlinks) problems.push(`${label}: an unexpected symlink is installed: ${s}`);
  for (const rel of walk.files) {
    if (!listed.has(rel)) problems.push(`${label}: an installed file is not in the manifest: ${rel}`); // F4: extra file
  }
  for (const [rel, f] of listed) {
    const file = toAbs(dest, rel);
    if (!fs.existsSync(file)) {
      problems.push(`${label}: an installed file is missing: ${rel}`); // F4: missing file
      continue;
    }
    const st = fs.statSync(file);
    if (st.size !== f.size) {
      problems.push(`${label}: the installed ${rel} has a different size than the manifest`);
      continue;
    }
    // F3: the file that landed must be the file the manifest hashed, not just the right length.
    if (sha256File(file) !== String(f.sha256 || "").toLowerCase()) problems.push(`${label}: the installed ${rel} differs from the manifest`);
    if ((st.mode & 0o777) !== f.mode) problems.push(`${label}: the installed ${rel} has a different mode than the manifest`);
  }
  return problems;
}

/**
 * The fastUpdate.js hook (design sec 3, RULING R2): install the package's prebuilt node_modules
 * trees. A's fastUpdate.js calls matchPrebuiltModules in fastClass and installPrebuiltModules
 * at its step 4b, with onStep("node-modules") (piece G's market binary follows at 4c as
 * "market-binary"); the phase info below rides the same step name, so D's timer sees one
 * "node-modules" block.
 * ctx: {
 *   installRoot, packageRoot,     absolute paths of the install and the package
 *   backupPath,                   the run's backup folder (must exist; old trees go to modules/)
 *   entries,                      matchPrebuiltModules().entries (re-matched when absent)
 *   appendModulesAside(entry),    REQUIRED: journal {dir, aside} | {dir, created: true} into the
 *                                 run state, the same modulesAside entries the full path writes
 *   log = () => {}, onStep = () => {}, onFile = null, simulateCrashAt = null, heartbeat = null
 * }
 * onStep("node-modules", {phase, dir, ...}) fires for the aside, copied and verified phases
 * (a handful of events per dir, never per file); onFile({dir, path, index, total}) is optional
 * per-file progress. Returns { ok: true, dirs, filesTotal, bytesTotal } or a refusal; a
 * SimulatedCrash is thrown for the injected crash points, leaving the journal for recover.
 */
function installPrebuiltModules(ctx) {
  const { installRoot, packageRoot, backupPath } = ctx || {};
  if (!installRoot || !packageRoot) return refused(refusal("PREBUILT_NO_INSTALL", "The prebuilt package install was called without an install or package root.", "This is an update-tool bug; use the full update path."));
  if (!backupPath || !fs.existsSync(backupPath)) {
    return refused(refusal("PREBUILT_NO_BACKUP", "The prebuilt packages cannot be installed without the run's backup folder.", "Use the full update path (npm ci)."));
  }
  if (typeof ctx.writeState !== "function") {
    return refused(refusal("PREBUILT_NO_JOURNAL", "The prebuilt packages cannot be installed without the run's state journal.", "This is an update-tool bug; use the full update path."));
  }
  // RULING 3: the journal is the run's own state file, written through ctx.writeState (piece A's
  // helper). A's writeState merges SHALLOW: writeState({ modulesAside: [x] }) REPLACES the array,
  // so every entry is appended to the list currently in the state file (deps.state.readState;
  // A sets [] before step 4b). The full path writes the same {dir, aside} / {dir, created: true}
  // entries, so recover, undo-update and auto-rollback read them unchanged; the commit step copies
  // st.modulesAside into the backup's program record.
  const asideList = [];
  const stateApi = ctx.deps && ctx.deps.state && typeof ctx.deps.state.readState === "function" ? ctx.deps.state : null;
  const appendAside = (entry) => {
    asideList.push(entry);
    const current = stateApi ? stateApi.readState(installRoot) : null;
    const base = current && Array.isArray(current.modulesAside) ? current.modulesAside : (stateApi ? [] : asideList.slice(0, -1));
    ctx.writeState({ modulesAside: [...base.map((e) => ({ ...e })), { ...entry }] });
  };
  let matched = null;
  // A hands back what match returned as `entry` (an empty object when it kept nothing): use the
  // matched entries when they are there, else re-match from the package.
  const handed = (ctx.entry && Array.isArray(ctx.entry.entries) && ctx.entry.entries.length ? ctx.entry.entries : null)
    || (Array.isArray(ctx.entries) && ctx.entries.length ? ctx.entries : null);
  if (handed) {
    matched = { entries: handed };
  } else {
    matched = matchPrebuiltModules({ installRoot, packageRoot });
    if (!matched.ok) {
      return refused(refusal("PREBUILT_NO_MATCH", `The package's prebuilt server packages do not match this install (${matched.reason}).`, "The update continues on the full path with npm ci."));
    }
  }
  const log = typeof ctx.log === "function" ? ctx.log : () => {};
  const onStep = typeof ctx.onStep === "function" ? ctx.onStep : () => {};
  const onFile = typeof ctx.onFile === "function" ? ctx.onFile : null;
  const crashAt = typeof ctx.simulateCrashAt === "function" ? ctx.simulateCrashAt : null;
  const assertAlive = () => { if (ctx.heartbeat && typeof ctx.heartbeat.assert === "function") ctx.heartbeat.assert(); };
  const maybeCrash = (info) => {
    if (crashAt && crashAt("node-modules", info)) throw new SimulatedCrash("node-modules");
  };

  const entryByDir = new Map(matched.entries.map((e) => [e.dir, e]));
  const journal = []; // {dir, aside?|created, dest} in aside order; the run state holds the same
  try {
    // 1) Every existing node_modules aside first, exactly as the full path does, so the old code
    // never runs on new packages and the journal describes each move before it happens.
    for (const dir of NODE_MODULE_DIRS) {
      const dest = dir ? toAbs(installRoot, `${dir}/node_modules`) : toAbs(installRoot, "node_modules");
      const label = dir || "root";
      const entry = entryByDir.get(dir);
      if (fs.existsSync(dest)) {
        const aside = path.join(backupPath, MODULES_DIR, label);
        fs.mkdirSync(path.dirname(aside), { recursive: true });
        // The journal entry is written before the rename: a crash in between leaves the old
        // tree in place and recover skips the missing aside; after the rename recover moves it
        // back. Never the other way round (F5).
        appendAside({ dir, aside });
        journal.push({ dir, aside, dest });
        renameRetry(dest, aside);
      } else if (entry && fs.existsSync(path.join(path.dirname(dest), "package.json"))) {
        appendAside({ dir, created: true });
        journal.push({ dir, created: true, dest });
      }
      onStep("node-modules", { phase: "aside", dir: label, files: entry ? entry.files.length : 0 });
      maybeCrash({ phase: "aside", dir: label });
    }
    // 2) Copy the prebuilt trees in, then re-read every file and prove it against the manifest.
    let filesTotal = 0;
    let bytesTotal = 0;
    const dirs = [];
    for (const entry of matched.entries) {
      const label = entry.dir || "root";
      const dest = entry.dir ? toAbs(installRoot, `${entry.dir}/node_modules`) : toAbs(installRoot, "node_modules");
      fs.mkdirSync(dest, { recursive: true });
      let bytes = 0;
      entry.files.forEach((f, index) => {
        const target = toAbs(dest, f.path);
        fs.mkdirSync(path.dirname(target), { recursive: true });
        fs.copyFileSync(toAbs(entry.sourceDir, f.path), target);
        fs.chmodSync(target, f.mode);
        bytes += f.size;
        assertAlive();
        const file = { dir: label, path: f.path, index: index + 1, total: entry.files.length };
        if (onFile) onFile(file);
        maybeCrash({ phase: "file", ...file });
      });
      filesTotal += entry.files.length;
      bytesTotal += bytes;
      onStep("node-modules", { phase: "copied", dir: label, files: entry.files.length, bytes });
      maybeCrash({ phase: "copied", dir: label });
      const problems = verifyInstalledTree(entry, dest, `prebuilt ${label}`);
      if (problems.length) throw Object.assign(new Error(problems[0]), { code: "PREBUILT_MODULES_VERIFY", problems });
      onStep("node-modules", { phase: "verified", dir: label, files: entry.files.length, bytes });
      dirs.push({ dir: entry.dir, files: entry.files.length, bytes });
    }
    log(`Server packages from the release: ${filesTotal} files (${sizeText(bytesTotal)}) installed from the package's prebuilt tree; the old packages are kept in the backup for undo.`);
    const line = `Server packages from the release: ${filesTotal} files (${sizeText(bytesTotal)}) installed.`;
    return { ok: true, dirs, filesTotal, bytesTotal, message: line, lines: [], warnings: [], refusals: [] };
  } catch (error) {
    if (error instanceof SimulatedCrash) throw error;
    // Anything else (copy error, verify failure): the old tree goes back by rename and the run
    // refuses. The journal entries stay; the existing rollback treats a returned aside as
    // already-back and a created entry as an empty removal, so this is idempotent with it.
    const failed = putBackAside(journal, installRoot);
    const code = error.code === "PREBUILT_MODULES_VERIFY" ? "PREBUILT_MODULES_VERIFY" : "PREBUILT_INSTALL_FAILED";
    if (failed.length) {
      return refused(refusal(code,
        `${error.message}. The old server packages could not be put back (${failed.map((f) => `${f.dir || "root"}: ${f.error}`).join("; ")}); they are still in the backup folder.`,
        "Run 'node tools/lu-update.js recover' to put them back, then run the update again.",
        { problems: error.problems || [], notRestored: failed }), { nothingChanged: false });
    }
    return refused(refusal(code,
      `${error.message}. The old server packages were put back; nothing else was changed.`,
      "Run the update again, or use the full update path (npm ci).",
      { problems: error.problems || [] }));
  }
}

// ---------------------------------------------------------------------------------------------
// Release-side build (RULING R1): the make-prebuilt.js dispatcher (piece G's file) calls
// buildPrebuiltModules and writes the shared manifest; this function never writes the manifest.

/** The npm ci of the release machine. Seam for tests; the real one uses the running Node's npm. */
function defaultRunNpmCi({ cwd, production }) {
  const npm = process.platform === "win32" ? { command: "npm.cmd", shell: true } : { command: "npm", shell: false };
  const r = require("node:child_process").spawnSync(npm.command, ["ci", ...(production ? ["--omit=dev"] : [])], { cwd, shell: npm.shell, encoding: "utf8" });
  return { ok: r.status === 0, code: r.status, output: `${r.stdout || ""}${r.stderr || ""}`.slice(-4000) };
}

/** A source tree must be a clean checkout: an uncommitted change would end up inside packages
 *  that no lockfile describes. A tree without .git (an exported archive) is accepted as is. */
function requireCleanTree(sourceTree, log = () => {}) {
  if (!fs.existsSync(path.join(sourceTree, ".git"))) return { ok: true, warnings: [], refusals: [] };
  const status = require("node:child_process").spawnSync("git", ["status", "--porcelain"], { cwd: sourceTree, encoding: "utf8" });
  if (status.status !== 0) {
    return refused(refusal("PREBUILT_SOURCE_GIT", `The source tree's git status could not be read (${`${status.stdout || ""}${status.stderr || ""}`.trim().split("\n")[0]}).`, "Build from a clean checkout of the release commit."));
  }
  if (`${status.stdout || ""}`.trim()) {
    return refused(refusal("PREBUILT_SOURCE_DIRTY", "The source tree has uncommitted changes, so its packages cannot be bound to the release's lockfile.", "Build from a clean checkout of the release commit (git worktree add --detach), or pass --repo and --commit."));
  }
  log("Source tree git status: clean.");
  return { ok: true, warnings: [], refusals: [] };
}

/**
 * Release-side builder (piece F; RULING R1: the make-prebuilt.js dispatcher, piece G's file,
 * calls this and owns the manifest write). { sourceTree, outRoot, runNpmCi?, log? } ->
 * { ok, nodeModules: [entry...], filesTotal, bytesTotal } or a refusal. For every package
 * location of a CLEAN checkout of the release commit (root and server/): `npm ci --omit=dev`,
 * hash every installed file, copy the tree into <outRoot>/prebuilt/node_modules/<dir>/ and
 * return the manifest's nodeModules array. npm's `.bin` shims are symlinks; each is materialized
 * as a regular executable copy of its target script (the manifest's sha then covers the bytes on
 * disk); a symlink whose target is missing, a directory, or outside the same node_modules tree is
 * refused. A root package named 'server' is refused (the layout's own folder). <outRoot> must
 * already carry the release's package.json and package-lock.json files: each entry's lockSha256
 * binds its tree to exactly that lockfile, and a package root whose lockfile differs from the
 * source tree's is refused.
 */
async function buildPrebuiltModules({ sourceTree, releaseRoot, outRoot, platform, arch, runNpmCi, log } = {}) {
  const say = typeof log === "function" ? log : () => {};
  const npm = typeof runNpmCi === "function" ? runNpmCi : defaultRunNpmCi;
  // RULING 3: piece G's make-prebuilt.js passes the release folder as `releaseRoot` (plus the
  // target platform/arch); `sourceTree` is the older name for the same folder. outRoot defaults
  // to the release folder.
  // fw5 join j5: the source is a clean checkout of the release commit, a DIFFERENT folder from the
  // package: npm ci in the package folder would leave a node_modules inside the release.
  const treeArg = sourceTree || releaseRoot;
  const tree = treeArg && path.resolve(treeArg);
  const out = (outRoot || releaseRoot || sourceTree) && path.resolve(outRoot || releaseRoot || sourceTree);
  // The tree is built by this machine's npm and Node: a different target cannot be produced here.
  if ((platform && platform !== process.platform) || (arch && arch !== process.arch)) {
    return refused(refusal("PREBUILT_TARGET_MISMATCH", `The prebuilt packages can only be built for the machine that builds them (${process.platform}/${process.arch}); ${platform || process.platform}/${arch || process.arch} was asked for.`, "Run make-prebuilt.js on a machine of the target platform."));
  }
  if (!tree || !fs.existsSync(tree)) {
    return refused(refusal("PREBUILT_NO_SOURCE", "The release tree to build the prebuilt packages from does not exist.", "Pass a clean checkout of the release commit."));
  }
  if (!out || !fs.existsSync(out)) {
    return refused(refusal("PREBUILT_NO_OUT", "The package root to write the prebuilt trees into does not exist.", "Assemble the release files into the package folder first (kit P2), then build."));
  }
  if (path.resolve(tree) === path.resolve(out)) {
    return refused(refusal("PREBUILT_SOURCE_IS_PACKAGE", "The source tree is the package folder itself, so npm ci would leave a node_modules inside the release.", "Build from a clean checkout of the release commit (pass it as the source), not from the package folder."));
  }
  const clean = requireCleanTree(tree, say);
  if (!clean.ok) return clean;

  // The package root must be the same release: its lockfiles are what an update will compare
  // each manifest entry against.
  for (const dir of NODE_MODULE_DIRS) {
    if (!fs.existsSync(path.join(tree, dir, "package.json"))) continue;
    if (!fs.existsSync(path.join(out, dir, "package.json"))) {
      return refused(refusal("PREBUILT_PACKAGE_INCOMPLETE", `The package root has no ${dir ? `${dir}/` : ""}package.json, so it is not the release the prebuilt trees are built from.`, "Assemble the release files into the package root first (kit P2), then build."));
    }
    if (!fs.existsSync(path.join(out, lockRel(dir)))) {
      return refused(refusal("PREBUILT_PACKAGE_INCOMPLETE", `The package root has no ${lockRel(dir)}, so a prebuilt tree cannot be bound to it.`, "Ship the release's lockfiles in the package."));
    }
    if (sha256File(path.join(out, lockRel(dir))) !== sha256File(path.join(tree, lockRel(dir)))) {
      return refused(refusal("PREBUILT_PACKAGE_LOCK_MISMATCH", `The package root's ${lockRel(dir)} differs from the release tree's, so its prebuilt tree would never be accepted.`, "Rebuild the package from the same release commit."));
    }
  }

  const nodeModules = [];
  let filesTotal = 0;
  let bytesTotal = 0;
  for (const dir of NODE_MODULE_DIRS) {
    const cwd = dir ? path.join(tree, dir) : tree;
    if (!fs.existsSync(path.join(cwd, "package.json"))) continue;
    const label = dir || "root";
    say(`npm ci --omit=dev in ${label === "root" ? "the release root" : label} ...`);
    const res = await Promise.resolve(npm({ cwd, production: true }));
    if (!res || !res.ok) {
      return refused(refusal("PREBUILT_NPM_FAILED", `npm ci failed in ${label === "root" ? "the release root" : label} (exit ${res ? res.code : "?"}): ${String(res ? res.output : "").trim().split("\n").slice(-3).join(" ")}`, "Fix the release tree's packages; the prebuilt set is not written."));
    }
    const modulesDir = path.join(cwd, "node_modules");
    if (!fs.existsSync(modulesDir)) {
      return refused(refusal("PREBUILT_NPM_FAILED", `npm ci produced no ${label}/node_modules.`, "Fix the release tree's packages; the prebuilt set is not written."));
    }
    const walk = walkFiles(modulesDir);
    // npm's `.bin` shims are symlinks to the package's bin script. Materialize each as a regular
    // executable copy of its target, so every file in the prebuilt tree is a plain file the
    // manifest can hash. Anything a symlink points at that is missing, a directory or outside
    // this node_modules tree is refused: the set must describe every byte it ships.
    const materialized = [];
    for (const rel of walk.symlinks) {
      const linkPath = path.join(modulesDir, rel);
      const resolved = path.resolve(path.dirname(linkPath), fs.readlinkSync(linkPath));
      const inside = path.relative(modulesDir, resolved);
      let st = null;
      try {
        st = fs.statSync(resolved);
      } catch { /* refused below */ }
      if (st === null || !st.isFile() || !inside || inside === ".." || inside.startsWith("../") || path.isAbsolute(inside)) {
        return refused(refusal("PREBUILT_SYMLINK_ESCAPE", `The ${label} node_modules contains a symlink whose target cannot be shipped (${rel}).`, "Resolve it or drop the package that creates it; a prebuilt set must describe every byte it ships."));
      }
      materialized.push({ path: rel, target: resolved, size: st.size, sha256: sha256File(resolved), mode: st.mode & 0o777 });
    }
    if (!dir && [...walk.files, ...walk.symlinks].some((rel) => rel === "server" || rel.startsWith("server/"))) {
      // The layout nests the server tree at prebuilt/node_modules/server, so a root package of
      // that name cannot be carried: refuse rather than ship a set that silently drops it.
      return refused(refusal("PREBUILT_NAME_COLLISION", "The root node_modules contains a top-level package named 'server', which the prebuilt layout cannot carry (prebuilt/node_modules/server is the server tree's folder).", "Rename or drop that package; a prebuilt set must describe every file it ships."));
    }
    let bytes = 0;
    const files = walk.files.map((rel) => {
      const st = fs.statSync(path.join(modulesDir, rel));
      bytes += st.size;
      return { path: rel, size: st.size, sha256: sha256File(path.join(modulesDir, rel)), mode: st.mode & 0o777 };
    });
    for (const m of materialized) {
      bytes += m.size;
      files.push({ path: m.path, size: m.size, sha256: m.sha256, mode: m.mode });
    }
    files.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
    filesTotal += files.length;
    bytesTotal += bytes;
    const dest = path.join(out, PREBUILT_MODULES_REL, dir);
    fs.rmSync(dest, { recursive: true, force: true });
    for (const f of files) {
      const to = path.join(dest, f.path);
      fs.mkdirSync(path.dirname(to), { recursive: true });
      fs.copyFileSync(path.join(modulesDir, f.path), to);
      fs.chmodSync(to, f.mode);
    }
    nodeModules.push({
      dir,
      platform: process.platform,
      arch: process.arch,
      nodeAbi: Number(process.versions.modules),
      lockSha256: sha256File(path.join(cwd, "package-lock.json")),
      files,
    });
    say(`${label}: ${files.length} files (${(bytes / (1024 * 1024)).toFixed(1)} MB) recorded and copied.`);
  }
  if (!nodeModules.length) {
    return refused(refusal("PREBUILT_NO_PACKAGES", "The release tree has no packages to prebuild.", "Nothing written."));
  }
  return { ok: true, nodeModules, filesTotal, bytesTotal, message: `${nodeModules.length} prebuilt package set(s), ${filesTotal} files`, warnings: [], refusals: [] };
}

module.exports = {
  MANIFEST_REL,
  PREBUILT_MODULES_REL,
  SCHEMA,
  NODE_MODULE_DIRS,
  MODULES_DIR,
  SimulatedCrash,
  readManifest,
  matchPrebuiltModules,
  installPrebuiltModules,
  putBackAside,
  buildPrebuiltModules,
  requireCleanTree,
  defaultRunNpmCi,
  sha256File,
  walkFiles,
  refusal,
};
