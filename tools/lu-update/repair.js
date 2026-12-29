"use strict";

// fw P5: `lu-update repair` and `undo-repair`. Design: internal-docs/DESIGN-fw-P5-repair-20261215.md.
//
// Re-verifies the installed PROGRAM files against the installed manifest (.evejs-installed-files.json,
// the list of files the last update installed) and the stamp (config/lu-version.json), using the
// matching release package for the expected bytes. Changed and missing files are put back from the
// package; extra files are listed and left alone. Every replaced file is first copied to
// _backup/lu-repair/<name>/ with a journal (repair.json), and undo-repair puts those bytes back.
//
// World and market data are never touched: this module does not load node:sqlite, the store fence or
// the world-level code, and it only walks program files (fullTree.programFileList skips the keep
// trees: _local, _backup, node_modules, market data). Server checks use ports, a process scan and the
// run lock; lease rows are not read because reading them opens the store.

const crypto = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");

const fullTree = require("./fullTree.js");
const inventory = require("./inventory.js");
const backup = require("./backup.js");
const runState = require("./state.js");
const stampModule = require("./stamp.js");
const launcherReceipt = require("./launcherReceipt.js");
const { renameWithRetry } = require("./atomicFile.js");

// What the package puts at one path. A full install holds the runtime package.json (without the
// checkout-only git hook), the same rule update and install use (fullTree.contentFor).
function expectedFor(pkg, rel, fullInstall) {
  const file = toAbs(pkg, rel);
  if (fullInstall && key(rel) === "package.json") {
    const text = fullTree.runtimePackageJson(file);
    return { text, sha: crypto.createHash("sha256").update(text).digest("hex"), size: Buffer.byteLength(text), mode: fs.statSync(file).mode & 0o777 };
  }
  return { source: file, sha: sha256File(file), size: fs.statSync(file).size, mode: fs.statSync(file).mode & 0o777 };
}

const { toAbs, key } = fullTree;
const REPAIR_DIR = path.join("_backup", "lu-repair");
const JOURNAL = "repair.json";
const FILES_DIR = "files";
const MANIFEST_SCHEMA = "evejs.installed-files.v1";

function refusal(code, message, next, details) {
  const out = { code, message, nothingChanged: true, next };
  if (details !== undefined) out.details = details;
  return out;
}

function refused(ref, extra = {}) {
  return { ok: false, refusals: [ref], warnings: [], ...extra };
}

function sha256File(file) {
  return require("./fileHash").sha256FileStream(file);
}

function readJson(file) {
  try {
    return JSON.parse(fs.readFileSync(file, "utf8").replace(/^﻿/, ""));
  } catch {
    return null;
  }
}

function safeRel(rel) {
  if (typeof rel !== "string" || rel === "" || rel.includes("\\") || rel.includes("\0")) return false;
  if (rel.startsWith("/") || /^[A-Za-z]:/.test(rel)) return false;
  return rel.split("/").every((part) => part !== "" && part !== "." && part !== "..");
}

function regularFile(file) {
  try {
    return fs.lstatSync(file).isFile();
  } catch {
    return false;
  }
}

function realOrNull(p) {
  try { return fs.realpathSync(p); } catch { return null; }
}

function insideRoot(realRoot, p) {
  return Boolean(p) && (p === realRoot || p.startsWith(realRoot + path.sep));
}

// This process and its parents (a shell in the install folder must not block its own repair).
function ancestorPids() {
  const out = new Set([process.pid]);
  let pid = process.ppid;
  for (let i = 0; i < 16 && pid > 1 && !out.has(pid); i += 1) {
    out.add(pid);
    try {
      const stat = fs.readFileSync(`/proc/${pid}/stat`, "utf8");
      pid = Number(stat.slice(stat.lastIndexOf(")") + 2).split(" ")[1]);
    } catch { break; }
  }
  return out;
}

const PID_FILES = ["logs/launcher-linux/.pids/server.pid", "logs/launcher-linux/.pids/market.pid"];
const LAUNCHER_WORDS = /evejs-linux-launcher|evejs-launcher|lu-launcher|market-server|server[\\/]index\.js/i;

// Linux, no store opened. A process counts when (a) its working folder (realpath of /proc/<pid>/cwd,
// the launcher's own method) or its program is inside the install and it is node or a market/launcher
// program, (b) its command line names this install and the server, market or launcher, or (c) a pid
// file of the launcher names a live process. An unreadable cwd (other user) is skipped: the ports cover it.
function defaultLauncherRunning(root) {
  const realRoot = realOrNull(path.resolve(root)) || path.resolve(root);
  for (const rel of PID_FILES) {
    let pid;
    try { pid = Number(fs.readFileSync(toAbs(root, rel), "utf8").trim()); } catch { continue; }
    if (!Number.isInteger(pid) || pid <= 1) continue;
    try { process.kill(pid, 0); return true; } catch (error) { if (error.code === "EPERM") return true; }
  }
  let pids;
  try {
    pids = fs.readdirSync("/proc").filter((n) => /^\d+$/.test(n));
  } catch {
    return false;
  }
  const skip = ancestorPids();
  for (const name of pids) {
    if (skip.has(Number(name))) continue;
    let cmd = "";
    try { cmd = fs.readFileSync(`/proc/${name}/cmdline`, "utf8").split("\0").join(" "); } catch { continue; }
    if (cmd.includes(realRoot) && LAUNCHER_WORDS.test(cmd)) return true;
    if (cmd.includes(path.resolve(root)) && LAUNCHER_WORDS.test(cmd)) return true;
    const cwd = realOrNull(`/proc/${name}/cwd`);
    const exe = realOrNull(`/proc/${name}/exe`);
    if (!insideRoot(realRoot, cwd) && !insideRoot(realRoot, exe)) continue;
    const program = path.basename(exe || "");
    if (/^(node|bun|market|evejs)/i.test(program) || LAUNCHER_WORDS.test(cmd) || insideRoot(realRoot, exe)) return true;
  }
  return false;
}

async function defaultProbePorts(root) {
  const ports = inventory.serverPorts(root);
  const opens = await Promise.all(ports.map((p) => inventory.probePort("127.0.0.1", p.port, 750)));
  return ports.filter((p, i) => opens[i]);
}

async function checkNothingRuns(root, deps) {
  const open = await (deps.probePorts || defaultProbePorts)(root);
  if (open && open.length) {
    return refusal("SERVER_RUNNING",
      `A server of this install is running (port ${open.map((p) => p.port).join(", ")} answers).`,
      "Stop the game and market servers, then run the command again.", { ports: open });
  }
  if ((deps.launcherRunning || defaultLauncherRunning)(root)) {
    return refusal("LAUNCHER_RUNNING", "The launcher or a server process of this install is running.",
      "Close the launcher and stop the servers, then run the command again.");
  }
  let state;
  try {
    state = runState.readState(root);
  } catch (error) {
    return refusal("RUN_UNFINISHED", `The LU update state could not be checked: ${error.message}.`, "Run 'node tools/lu-update.js status'.");
  }
  if (state) {
    return refusal("RUN_UNFINISHED", `An LU ${state.op || "restore or update"} did not finish.`, runState.recoverHint(root, state));
  }
  return null;
}

function repairRoot(root) {
  return toAbs(path.resolve(root), REPAIR_DIR.split(path.sep).join("/"));
}

function stampName(now) {
  const d = new Date(now);
  const p = (n, w = 2) => String(n).padStart(w, "0");
  return `${d.getUTCFullYear()}-${p(d.getUTCMonth() + 1)}-${p(d.getUTCDate())}_${p(d.getUTCHours())}${p(d.getUTCMinutes())}${p(d.getUTCSeconds())}-repair`;
}

// Temp file beside the target, then rename: a reader never sees half a file.
function placeFile(target, source, mode, text) {
  fs.mkdirSync(path.dirname(target), { recursive: true });
  const tmp = `${target}.lu-repair-new`;
  if (text !== undefined) fs.writeFileSync(tmp, text); else fs.copyFileSync(source, tmp);
  if (mode !== undefined) {
    try { fs.chmodSync(tmp, mode); } catch { /* modes are kept where the file system allows it */ }
  }
  renameWithRetry(tmp, target);
}

function pruneEmptyParents(root, rel) {
  let dir = path.dirname(toAbs(root, rel));
  const stop = path.resolve(root);
  while (dir !== stop && dir.startsWith(stop + path.sep)) {
    try { fs.rmdirSync(dir); } catch { return; }
    dir = path.dirname(dir);
  }
}

const RECEIPT_COPY = "receipt.before"; // the pre-repair launcher receipt, byte for byte, in the repair backup

// P8 join: the launcher refuses a folder whose receipt setup_sha256 differs from the setup script it
// holds. A repair or undo-repair can change that script, so the receipt follows it, written the way an
// update writes it (launcherReceipt.rewriteReceipt). A receipt that already matches is left alone, and a
// folder without the launcher receipt never gets one. Returns a warning text or null; never throws.
function followReceipt(root, stamp) {
  try {
    const data = launcherReceipt.readReceipt(root);
    if (!data) return null;
    const setup = toAbs(root, launcherReceipt.SETUP_SCRIPT_REL);
    if (regularFile(setup) && data.setup_sha256 === sha256File(setup)) return null;
    const r = launcherReceipt.rewriteReceipt({ installRoot: root, commit: stamp && stamp.commit, release: stamp && stamp.luRelease });
    return r.rewritten ? null : `The launcher's install receipt was not rewritten: ${r.reason}.`;
  } catch (error) {
    return `The launcher's install receipt was not rewritten: ${error.message}.`;
  }
}

// undo-repair: the launcher receipt goes back to the exact bytes the repair saved (as undo-update does),
// never re-hashed to the script that comes back: a modified script must stay unaccepted by the launcher.
// Left alone when the receipt is not what the repair left (changed since). Returns a warning or null.
function restoreReceipt(root, chosen) {
  const info = chosen.journal.receipt;
  if (!info || !info.sha256Before) return null;
  try {
    const saved = path.join(chosen.path, RECEIPT_COPY);
    if (!regularFile(saved) || sha256File(saved) !== info.sha256Before) return `The saved launcher receipt of ${chosen.name} is missing or damaged; the receipt was left as it is.`;
    const file = toAbs(root, launcherReceipt.RECEIPT_REL);
    const now = regularFile(file) ? sha256File(file) : null;
    if (now === info.sha256Before) return null;
    if (now !== null && info.sha256After && now !== info.sha256After) return "The launcher's install receipt changed after the repair; it was left as it is.";
    placeFile(file, saved, info.mode);
    return null;
  } catch (error) {
    return `The launcher's install receipt was not put back: ${error.message}.`;
  }
}

/**
 * Scan: { ok, stamp, changed, missing, extra, ok: files that match } or a refusal.
 * Reads the stamp, manifest, policy, program files and the package's files. Nothing else.
 */
function scan(root, pkg) {
  if (!pkg || !fs.existsSync(pkg) || !fs.statSync(pkg).isDirectory()) {
    return refused(refusal("PACKAGE_NOT_FOUND", `There is no package folder at ${pkg}.`, "Name the folder of the unpacked LU release this install came from."));
  }
  if (path.resolve(pkg) === path.resolve(root)) {
    return refused(refusal("PACKAGE_IS_INSTALL", "The package and the install are the same folder.", "Run the tool from the matching release with --install <your install>."));
  }
  let installed;
  let pkgRead;
  try {
    installed = stampModule.readStamp(root);
    pkgRead = stampModule.readStamp(pkg);
  } catch (error) {
    return refused(refusal("STAMP_UNREADABLE", error.message, "Repair or remove the broken config/lu-version.json named above."));
  }
  const stamp = installed.stamp;
  if (!installed.present || !stamp.luRelease || !stamp.commit) {
    return refused(refusal("NO_STAMP", "This install has no LU version stamp with a release and commit, so the matching package cannot be identified.",
      "Use 'update' with the release you want instead; repair needs a stamped install."));
  }
  const pstamp = pkgRead.present ? pkgRead.stamp : null;
  if (!pstamp || pstamp.luRelease !== stamp.luRelease || pstamp.commit !== stamp.commit || pstamp.evejsVersion !== stamp.evejsVersion) {
    return refused(refusal("PACKAGE_MISMATCH",
      `No package for the installed release is available: the install is LU ${stamp.luRelease} (commit ${String(stamp.commit).slice(0, 12)}), ` +
        `the folder given is ${pstamp ? `LU ${pstamp.luRelease} (commit ${String(pstamp.commit).slice(0, 12)})` : "a folder without an LU stamp"}.`,
      "Unpack the exact release this install was updated to and run repair from it (or name it as the first argument)."));
  }
  // The package's policy (already matched by stamp), united with the install's when it still loads:
  // the policy file is itself a manifest file and may be the damaged one.
  let ownPolicy = null;
  let theirs = null;
  try { ownPolicy = fullTree.loadPolicy(root); } catch { ownPolicy = null; }
  try { theirs = fullTree.loadPolicy(pkg); } catch { theirs = null; }
  const manifestPolicy = ownPolicy && theirs ? fullTree.unionPolicy(ownPolicy, theirs) : ownPolicy || theirs;
  if (!manifestPolicy) {
    return refused(refusal("POLICY_MISSING", "Neither this install nor the package has a readable tools/Updater/update-policy.json.",
      "Use an intact copy of the release as the package."));
  }
  const manifestRel = manifestPolicy.installedFilesManifest;
  const manifest = readJson(toAbs(root, manifestRel));
  if (!manifest || manifest.schema !== MANIFEST_SCHEMA || !Array.isArray(manifest.files)) {
    return refused(refusal("NO_MANIFEST", `The installed-files list ${manifestRel} is missing or unreadable, so the files this release owns are not known.`,
      "Run 'update' from this release once to write it; repair will not guess."));
  }
  if (manifest.version !== stamp.evejsVersion) {
    return refused(refusal("STAMP_MANIFEST_MISMATCH",
      `The stamp says EveJS ${stamp.evejsVersion} but the installed-files list was written for EveJS ${manifest.version}.`,
      "Run 'update' from the matching release to make them agree; repair will not choose between them."));
  }
  const listed = [];
  const stray = [];
  for (const rel of manifest.files) {
    if (!safeRel(rel)) return refused(refusal("STAMP_MANIFEST_MISMATCH", `The installed-files list names an unsafe path (${String(rel)}).`, "Run 'update' from the matching release to rewrite it."));
    if (!regularFile(toAbs(pkg, rel))) stray.push(rel);
    else listed.push(rel);
  }
  if (stray.length) {
    return refused(refusal("STAMP_MANIFEST_MISMATCH",
      `The installed-files list names ${stray.length} file(s) the package does not have (first: ${stray[0]}), so the package is not the release that wrote it.`,
      "Use the exact release this install was updated to, or run 'update' to rewrite the list.", { files: stray.slice(0, 20) }));
  }
  const fullInstall = inventory.detectInstallShape(root).shape === "full-install";
  const changed = [];
  const missing = [];
  const folders = [];
  let intact = 0;
  for (const rel of listed) {
    const target = toAbs(root, rel);
    let st = null;
    try { st = fs.lstatSync(target); } catch { st = null; }
    if (!st) { missing.push(rel); continue; }
    if (st.isDirectory()) { folders.push(rel); continue; }
    if (!st.isFile()) { changed.push(rel); continue; }
    const want = expectedFor(pkg, rel, fullInstall);
    let same = false;
    try { same = st.size === want.size && sha256File(target) === want.sha; } catch { same = false; } // unreadable counts as changed
    if (same) intact += 1; else changed.push(rel);
  }
  if (folders.length) {
    return refused(refusal("PATH_IS_FOLDER", `A folder stands where the release has a file (${folders[0]}). Repair will not delete a folder.`,
      "Move or remove that folder yourself, then run repair again.", { folders }));
  }
  const own = new Set(listed.map(key));
  own.add(key(fullTree.STAMP_REL));
  own.add(key(manifestRel));
  const extra = fullTree.programFileList(root, manifestPolicy).files
    .filter((rel) => !own.has(key(rel)) && !fullTree.settingsRule(manifestPolicy, rel)).sort();
  return { ok: true, stamp, fullInstall, changed: changed.sort(), missing: missing.sort(), extra, intact };
}

function lines(found) {
  const out = [`Installed LU ${found.stamp.luRelease} (commit ${String(found.stamp.commit).slice(0, 12)}): ${found.intact} file(s) match, ` +
    `${found.changed.length} changed, ${found.missing.length} missing, ${found.extra.length} extra.`];
  for (const rel of found.changed) out.push(`  changed: ${rel}`);
  for (const rel of found.missing) out.push(`  missing: ${rel}`);
  for (const rel of found.extra.slice(0, 50)) out.push(`  extra (left alone): ${rel}`);
  if (found.extra.length > 50) out.push(`  ... and ${found.extra.length - 50} more extra files (left alone)`);
  return out;
}

function listRepairs(root) {
  const base = repairRoot(root);
  let names;
  try { names = fs.readdirSync(base, { withFileTypes: true }).filter((d) => d.isDirectory()).map((d) => d.name); } catch { return []; }
  return names.sort().reverse().map((name) => ({ name, path: path.join(base, name), journal: readJson(path.join(base, name, JOURNAL)) }));
}

/**
 * repairInstall(installRoot, packageRoot, { yes?, dryRun?, confirm?(lines)->bool, log?, now?, deps? })
 *   -> { ok, changed, missing, extra, backup?, lines, refusals }.
 * deps: { probePorts(root), launcherRunning(root) } (tests).
 */
async function repairInstall(installRoot, packageRoot, options = {}) {
  const root = path.resolve(installRoot);
  const pkg = packageRoot ? path.resolve(packageRoot) : packageRoot;
  const deps = options.deps || {};
  const log = options.log || (() => {});
  const running = await checkNothingRuns(root, deps);
  if (running && !options.dryRun) return refused(running);
  const found = scan(root, pkg);
  if (!found.ok) return found;
  const report = lines(found);
  const base = { ok: true, changed: found.changed, missing: found.missing, extra: found.extra, lines: report, warnings: [] };
  if (options.dryRun) return { ...base, dryRun: true, warnings: running ? [running.message] : [] };
  if (running) return refused(running);
  if (!found.changed.length && !found.missing.length) {
    return { ...base, lines: [...report, "Nothing to repair: every file the release installed matches the package."] };
  }
  if (!options.yes) {
    const answer = options.confirm ? await options.confirm([...report, "Repair puts the changed and missing files back from the package. The files it replaces are backed up first."]) : false;
    if (!answer) {
      return refused(refusal("CONFIRM_NEEDED", "A repair replaces program files, so it needs a yes.", "Run it again with --yes."));
    }
  }

  const lock = backup.acquireRunLock(root, { command: "repair" });
  if (lock.ok === false) return refused(lock.refusals[0]);
  let dir = null;
  let journalWritten = false;
  try {
    // The state and the running check again, now that no other tool run can start.
    const again = await checkNothingRuns(root, deps);
    if (again) return refused(again);
    const now = options.now ?? Date.now();
    const rootDir = repairRoot(root);
    let name = stampName(now);
    for (let n = 2; fs.existsSync(path.join(rootDir, name)); n += 1) name = `${stampName(now)}-${n}`;
    dir = path.join(rootDir, name);
    fs.mkdirSync(path.join(dir, FILES_DIR), { recursive: true });
    const entries = [];
    for (const rel of [...found.changed, ...found.missing].sort()) {
      const target = toAbs(root, rel);
      const want = expectedFor(pkg, rel, found.fullInstall);
      const entry = { path: rel, was: found.missing.includes(rel) ? "missing" : "changed", mode: want.mode, sha256After: want.sha };
      if (entry.was === "changed") {
        const st = fs.lstatSync(target);
        if (st.isFile()) {
          const copy = toAbs(path.join(dir, FILES_DIR), rel);
          fs.mkdirSync(path.dirname(copy), { recursive: true });
          fs.copyFileSync(target, copy);
          entry.sha256Before = sha256File(copy);
          entry.sizeBefore = st.size;
          entry.beforeMode = st.mode & 0o777;
        } else {
          entry.notFile = true; // a link or folder stood where a file belongs; it is not backed up
        }
      }
      entries.push(entry);
    }
    // The launcher receipt as it was: undo-repair puts these exact bytes back (never a re-hash of what it restores).
    let receiptInfo = null;
    const receiptFile = toAbs(root, launcherReceipt.RECEIPT_REL);
    if (launcherReceipt.hasLauncherReceipt(root) && regularFile(receiptFile)) {
      fs.copyFileSync(receiptFile, path.join(dir, RECEIPT_COPY));
      receiptInfo = { sha256Before: sha256File(receiptFile), mode: fs.statSync(receiptFile).mode & 0o777, sha256After: null };
    }
    const journal = { format: 1, createdAt: new Date(now).toISOString(), stamp: found.stamp, packageRoot: pkg,
      committed: false, undone: false, files: entries, receipt: receiptInfo };
    // The journal exists before the first replace, so a cut-off run is still undoable.
    fullTree.writeTextAtomic(path.join(dir, JOURNAL), `${JSON.stringify(journal, null, 2)}\n`);
    journalWritten = true;
    log(`Backed up ${entries.filter((e) => e.sha256Before).length} file(s) to ${dir}.`);
    for (const entry of entries) {
      const target = toAbs(root, entry.path);
      if (entry.notFile) fs.rmSync(target, { force: true }); // a link: removing it never reaches what it points at
      const want = expectedFor(pkg, entry.path, found.fullInstall);
      placeFile(target, want.source, entry.mode, want.text);
      if (sha256File(target) !== entry.sha256After) throw Object.assign(new Error(`${entry.path} does not match the package after the copy`), { code: "REPAIR_VERIFY_FAILED" });
      log(`Restored ${entry.path}.`);
    }
    const receiptWarning = followReceipt(root, found.stamp);
    if (receiptInfo && regularFile(receiptFile)) receiptInfo.sha256After = sha256File(receiptFile);
    fullTree.writeTextAtomic(path.join(dir, JOURNAL), `${JSON.stringify({ ...journal, committed: true }, null, 2)}\n`);
    return { ...base, backup: { name, path: dir }, warnings: receiptWarning ? [receiptWarning] : [],
      lines: [...report, `Repaired ${entries.length} file(s). The replaced files are saved in ${dir}; 'undo-repair' puts them back.`] };
  } catch (error) {
    if (!journalWritten) {
      // Nothing was replaced yet: leave no folder behind, so undo-repair never meets a journal-less one.
      if (dir) fs.rmSync(dir, { recursive: true, force: true });
      return { ok: false, warnings: [], refusals: [refusal("REPAIR_FAILED", `The repair could not start: ${error.message}.`, "Fix the problem named above and try again.")] };
    }
    return { ok: false, warnings: [], changed: found.changed, missing: found.missing, extra: found.extra,
      refusals: [{ code: "REPAIR_FAILED", message: `The repair stopped: ${error.message}.`, nothingChanged: false,
        next: dir ? `Run 'node tools/lu-update.js undo-repair --install "${root}"' to put back the files it replaced, then try again.` : "Try again." }] };
  } finally {
    lock.release();
  }
}

/**
 * undoRepair(installRoot, { backup?: name, yes?, confirm?, deps?, log? }) -> { ok, restored, removed, lines }.
 * Picks the newest repair that is not undone (or the named one) and puts back exactly what it replaced.
 */
async function undoRepair(installRoot, options = {}) {
  const root = path.resolve(installRoot);
  const deps = options.deps || {};
  const log = options.log || (() => {});
  const running = await checkNothingRuns(root, deps);
  if (running) return refused(running);
  const all = listRepairs(root);
  const chosen = options.backup ? all.find((r) => r.name === options.backup) : all.find((r) => r.journal && !r.journal.undone);
  if (!chosen || !chosen.journal || !Array.isArray(chosen.journal.files)) {
    return refused(refusal("NO_REPAIR_BACKUP", options.backup ? `There is no repair backup named ${options.backup}.` : "There is no repair to undo.",
      "Nothing was repaired here, or it is already undone."));
  }
  if (chosen.journal.undone) return refused(refusal("NO_REPAIR_BACKUP", `${chosen.name} is already undone.`, "Name another repair backup with --backup."));
  for (const entry of chosen.journal.files) {
    if (!safeRel(entry.path)) return refused(refusal("REPAIR_BACKUP_DAMAGED", `The journal of ${chosen.name} names an unsafe path.`, "Do not use this backup."));
    if (entry.sha256Before) {
      const copy = toAbs(path.join(chosen.path, FILES_DIR), entry.path);
      if (!regularFile(copy) || sha256File(copy) !== entry.sha256Before) {
        return refused(refusal("REPAIR_BACKUP_DAMAGED", `The saved copy of ${entry.path} in ${chosen.name} is missing or damaged.`, "Do not use this backup."));
      }
    }
  }
  // The undo only fits the release and the files the repair left: after a later update, undo-update or
  // an edit, it would write old bytes over something newer.
  let current;
  try { current = stampModule.readStamp(root); } catch (error) {
    return refused(refusal("STAMP_UNREADABLE", error.message, "Repair or remove the broken config/lu-version.json named above."));
  }
  const was = chosen.journal.stamp || {};
  if (!current.present || current.stamp.luRelease !== was.luRelease || current.stamp.commit !== was.commit) {
    return refused(refusal("REPAIR_STALE", `The install is no longer LU ${was.luRelease} (commit ${String(was.commit).slice(0, 12)}), so ${chosen.name} does not fit it any more.`,
      "Nothing was undone. Use undo-update or restore to go back further."));
  }
  const drifted = [];
  for (const entry of chosen.journal.files) {
    const target = toAbs(root, entry.path);
    let sha = null;
    try { if (regularFile(target)) sha = sha256File(target); } catch { sha = null; }
    // Also accept the 'before' state (or absent, for a restored-missing file): a cut-off undo leaves some files
    // already undone, and putting those back again is a no-op, so the undo stays safe to repeat.
    const fits = sha === entry.sha256After || sha === (entry.sha256Before || null);
    if (!fits) drifted.push(entry.path);
  }
  if (drifted.length) {
    return refused(refusal("REPAIR_STALE", `${drifted.length} file(s) are not as ${chosen.name} left them (first: ${drifted[0]}); they were changed after the repair.`,
      "Nothing was undone, so later changes are not overwritten.", { files: drifted.slice(0, 20) }));
  }
  if (!options.yes) {
    const answer = options.confirm ? await options.confirm([`Undo ${chosen.name}: ${chosen.journal.files.length} file(s) go back to how they were before the repair.`]) : false;
    if (!answer) return refused(refusal("CONFIRM_NEEDED", "An undo replaces program files, so it needs a yes.", "Run it again with --yes."));
  }
  const lock = backup.acquireRunLock(root, { command: "undo-repair" });
  if (lock.ok === false) return refused(lock.refusals[0]);
  try {
    const restored = [];
    const removed = [];
    for (const entry of chosen.journal.files) {
      const target = toAbs(root, entry.path);
      if (entry.sha256Before) {
        placeFile(target, toAbs(path.join(chosen.path, FILES_DIR), entry.path), entry.beforeMode);
        restored.push(entry.path);
      } else if (entry.was === "missing") {
        fs.rmSync(target, { force: true });
        pruneEmptyParents(root, entry.path);
        removed.push(entry.path);
      }
      log(`Undid ${entry.path}.`);
    }
    fullTree.writeTextAtomic(path.join(chosen.path, JOURNAL), `${JSON.stringify({ ...chosen.journal, undone: true, undoneAt: new Date().toISOString() }, null, 2)}\n`);
    const receiptWarning = restoreReceipt(root, chosen);
    return { ok: true, restored, removed, warnings: receiptWarning ? [receiptWarning] : [],
      lines: [`Undid ${chosen.name}: ${restored.length} file(s) put back, ${removed.length} restored-missing file(s) removed again.`] };
  } catch (error) {
    return { ok: false, warnings: [], refusals: [{ code: "UNDO_REPAIR_FAILED", message: `The undo stopped: ${error.message}.`, nothingChanged: false,
      next: "Run undo-repair again; it is safe to repeat." }] };
  } finally {
    lock.release();
  }
}

module.exports = { repairInstall, undoRepair, scan, listRepairs, REPAIR_DIR, launcherRunning: defaultLauncherRunning };
