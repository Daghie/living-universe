"use strict";

// Port to 261126.2 install step: the new folder is made with `cp -a` from the owner's stock install,
// so its `.evejs-linux.conf` still names the stock folder on line 1 (EVEJS_REPO=...). The launcher
// reads that line to find the repo it starts, so the new folder must name itself. This rewrites ONLY
// that key, in the quoting the Linux setup wrote it in (bash `printf %q`: a backslash before every
// character the shell would treat specially, e.g. spaces), keeps every other byte and the file mode,
// and writes atomically. Fail-closed: nothing is written when the target is inside a folder the owner
// is playing from or inside the untouched stock reference, when a play-named folder's
// config/version.json contradicts the version its name declares, when the conf is missing, or when it
// does not have exactly one EVEJS_REPO line.
//
// The owner's folders are never found by one fixed name (owner requirement, 5 Dec 2026: the old
// play folder 'EveJS LU' was removed on purpose, the play folder is now
// 'EveJS 261126.2 with LU 261201.1', the next one 'EveJS 261130.2 with LU <release>'):
//   - a folder the LU tool wrote (its config/lu-version.json stamp or its _local/lu-install record
//     is there) is a LAST-UPDATED LU FOLDER — the owner may be playing from it;
//   - a folder named "EveJS <EveJS version> with LU <LU release>" is a NEW NAMED FOLDER — the
//     destination of the next install, before or after it gains the stamp.
// A target is accepted only when its config/version.json holds the expected EveJS version; a
// missing folder, a different version or neither shape is refused with what to name instead. The
// tool never guesses a folder and never falls back to a fixed name or default.

const fs = require("node:fs");
const path = require("node:path");

const CONF_NAME = ".evejs-linux.conf";
const VERSION_REL = path.join("config", "version.json");
// A PLAYED marker says the owner has an LU install here (the stamp is written last on install and
// update; the full-install record is the installer's). The direct-deploy receipts are added by
// create-receipts to the NEW folder before its launcher conf is rewritten (install step 3b -> 3c),
// so they make the folder an update TARGET but never fall under the write protection.
const PLAYED_MARKERS = Object.freeze([
  path.join("config", "lu-version.json"),
  path.join("_local", "lu-install", "install.json"),
]);
const TARGET_MARKERS = Object.freeze([...PLAYED_MARKERS, path.join("_local", "living-universe-direct-deploy", "install.json")]);
// P8: the LU launcher's own install receipt also makes a folder an update target (checked by content, not by name).
const launcherReceipt = require("./launcherReceipt.js");
const OWNER_PARENT = "/srv/drive3";
// "EveJS 261130.2 with LU 261205.1" and the older "EveJS LU" (no release suffix).
const PLAY_FOLDER_NAME = /^EveJS (\d{6}\.\d+|\d+\.\d+\.\d+) with LU(?: |$)/;

// The owner's untouched stock reference and the old play folder name; a folder that is still there
// keeps exactly its old protection. New and current play folders are protected by content below.
const PROTECTED_FOLDERS = Object.freeze([
  "/srv/drive3/EveJS LU",
  "/srv/evejs-update-test",
]);
const OWNER_OLD_FOLDERS = PROTECTED_FOLDERS;
// bash escapes ~ and # only at the start of a word; a path starts with "/", so they are safe here.
const SAFE = /[A-Za-z0-9_.,:/@%+=~#-]/;

function refusal(code, message) {
  const error = new Error(message);
  error.code = code;
  return error;
}

/** bash printf %q for a path: backslash before each ASCII character that is not shell-safe. */
function shellQuote(value) {
  let out = "";
  for (const ch of value) {
    if (/[\u0000-\u001f\u007f]/.test(ch)) throw refusal("CONF_PATH", "The folder name has a control character; the conf line cannot hold it.");
    out += SAFE.test(ch) || ch.charCodeAt(0) > 127 ? ch : `\\${ch}`;
  }
  return out;
}

/** The EveJS version config/version.json names, or null when it is missing or unreadable. */
function readEvejsVersion(root) {
  try {
    const value = JSON.parse(fs.readFileSync(path.join(root, VERSION_REL), "utf8").replace(/^﻿/, ""));
    return typeof value.evejsVersion === "string" && value.evejsVersion.trim() ? value.evejsVersion.trim() : null;
  } catch {
    return null;
  }
}

/**
 * What a folder is to this tool, by what it holds (never by one fitted name):
 *   "lu-install"  an LU install (its stamp or an installer record is there) = a last-updated LU folder;
 *   "new-named"   named "EveJS <EveJS version> with LU <LU release>" = a new named folder;
 *   null          neither (a stock tree, an unrelated folder).
 * Existence is not required for "new-named": the next folder is protected/tested by its shape.
 */
function hasMarker(root, markers) {
  return markers.some((rel) => fs.existsSync(path.join(path.resolve(root), rel)));
}

function isPlayedInstall(root) {
  return hasMarker(root, PLAYED_MARKERS);
}

function folderKind(root) {
  const resolved = path.resolve(root);
  if (hasMarker(resolved, TARGET_MARKERS) || launcherReceipt.hasLauncherReceipt(resolved)) return "lu-install";
  return PLAY_FOLDER_NAME.test(path.basename(resolved)) ? "new-named" : null;
}

/**
 * True when `target` is the owner's play folder or lies inside one under `ownerParent`:
 *   - the folder itself is protected when it is an LU install (the last-updated LU folder, whatever
 *     its name) — a named folder under construction is the install target and is not;
 *   - anything deeper inside a play-named folder, or inside an LU install, is protected.
 * A named folder that is gone still protects by name, so a stray path cannot create it by accident.
 */
function insideOwnerPlayTree(target, ownerParent = OWNER_PARENT) {
  const parent = path.resolve(ownerParent);
  const relative = path.relative(parent, path.resolve(target));
  if (relative === "" || path.isAbsolute(relative) || relative === ".." || relative.startsWith(".." + path.sep)) return false;
  const parts = relative.split(path.sep);
  const top = path.join(parent, parts[0]);
  if (parts.length > 1) return PLAY_FOLDER_NAME.test(parts[0]) || isPlayedInstall(top);
  return isPlayedInstall(top);
}

/**
 * The folders under ownerParent the tool must never write: the legacy names above and every
 * last-updated LU folder, found by its stamp/install record. The current play folder is protected
 * even when its name does not follow the pattern, and stays protected when its name changes.
 */
function protectedFolders({ ownerParent = OWNER_PARENT } = {}) {
  const list = [...PROTECTED_FOLDERS];
  let entries = [];
  try {
    entries = fs.readdirSync(ownerParent, { withFileTypes: true });
  } catch {
    return list;
  }
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    const folder = path.join(ownerParent, entry.name);
    if (isPlayedInstall(folder)) list.push(folder);
  }
  return [...new Set(list)];
}

function inside(parent, child) {
  const relative = path.relative(parent, child);
  return relative === "" || (!path.isAbsolute(relative) && relative !== ".." && !relative.startsWith(".." + path.sep));
}

/** Throws `code` when `root` (real path) or `given` lies inside a folder the tool must not write. */
function assertNotProtected(root, given, list, code, { ownerParent = OWNER_PARENT } = {}) {
  for (const old of list) {
    let oldReal = path.resolve(old);
    try {
      oldReal = fs.realpathSync.native(old);
    } catch {
      /* a protected folder that is not there cannot contain anything */
    }
    if (inside(oldReal, root) || inside(path.resolve(old), path.resolve(given))) {
      throw refusal(code, `${root} is inside ${old}, a folder the owner keeps untouched (the one played from, or the stock reference). Nothing was changed.`);
    }
  }
  if (insideOwnerPlayTree(root, ownerParent) || insideOwnerPlayTree(path.resolve(given), ownerParent)) {
    throw refusal(code, `${root} is the owner's play folder (found by its LU install, not by a fixed name) or inside one. Nothing was changed.`);
  }
}

/** Last time the LU tool wrote this folder: the stamp is written last on install and update. */
function lastUpdatedAt(folder) {
  for (const rel of TARGET_MARKERS) {
    const stat = fs.statSync(path.join(folder, rel), { throwIfNoEntry: false });
    if (stat && stat.isFile()) return stat.mtimeMs;
  }
  const stat = fs.statSync(folder, { throwIfNoEntry: false });
  return stat ? stat.mtimeMs : 0;
}

function checkTarget(folder, expectedEvejsVersion) {
  if (typeof folder !== "string" || !path.isAbsolute(folder)) {
    throw refusal("TARGET_MISSING", "Name the folder to update with its absolute path (the last-updated LU folder or the new named folder). Nothing is guessed.");
  }
  const root = path.resolve(folder);
  const stat = fs.lstatSync(root, { throwIfNoEntry: false });
  if (!stat || !stat.isDirectory()) {
    throw refusal("TARGET_MISSING", `There is no folder at ${root}. Name the last-updated LU folder or the new named folder ("EveJS <version> with LU <release>"); nothing is guessed and there is no default folder.`);
  }
  const version = readEvejsVersion(root);
  if (!version) {
    throw refusal("TARGET_VERSION", `${root} has no readable config/version.json EveJS version, so it cannot be the update target. Name the last-updated LU folder or the new named folder.`);
  }
  if (expectedEvejsVersion && version !== expectedEvejsVersion) {
    throw refusal("TARGET_VERSION", `${root} is EveJS ${version}, but this release expects EveJS ${expectedEvejsVersion}. Name the folder that holds the expected version (the last-updated LU folder or the new named folder).`);
  }
  const kind = folderKind(root);
  if (!kind) {
    throw refusal("TARGET_KIND", `${root} is neither a last-updated LU folder (no ${TARGET_MARKERS.join(" or ")}) nor the new named folder ("EveJS <version> with LU <release>"). Name the folder to update.`);
  }
  return { folder: fs.realpathSync.native(root), kind, evejsVersion: version };
}

/**
 * resolveTarget({ folder?, expectedEvejsVersion?, ownerParent? }) -> { folder, kind, evejsVersion }
 * The update tool's target rule (owner, 5 Dec 2026): the target is EITHER the last-updated LU
 * folder (the newest LU install found) OR the new named folder, and ONLY when its
 * config/version.json holds the expected EveJS version. With `folder` the given folder is checked;
 * without it the owner drive is searched. A missing folder, a wrong version, neither shape or more
 * than one match is refused with what to name instead: no guess and no default.
 */
function resolveTarget({ folder, expectedEvejsVersion, ownerParent = OWNER_PARENT } = {}) {
  if (folder !== undefined) return checkTarget(folder, expectedEvejsVersion);
  let entries = [];
  try {
    entries = fs.readdirSync(ownerParent, { withFileTypes: true });
  } catch {
    entries = [];
  }
  const candidates = [];
  let newest = null;
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    const dir = path.join(ownerParent, entry.name);
    const kind = folderKind(dir);
    if (PLAY_FOLDER_NAME.test(entry.name)) candidates.push({ folder: dir, kind: kind === "lu-install" ? "lu-install" : "new-named" });
    if (kind === "lu-install") {
      const at = lastUpdatedAt(dir);
      if (!newest || at > newest.at) newest = { folder: dir, at };
    }
  }
  // The last-updated LU folder may carry an older name ("EveJS LU Latest"): it is a candidate too.
  if (newest && !candidates.some((candidate) => candidate.folder === newest.folder)) candidates.push({ folder: newest.folder, kind: "lu-install" });
  const matches = [];
  for (const candidate of candidates) {
    const version = readEvejsVersion(candidate.folder);
    if (version && (!expectedEvejsVersion || version === expectedEvejsVersion)) matches.push({ ...candidate, evejsVersion: version });
  }
  if (matches.length === 1) return { folder: fs.realpathSync.native(matches[0].folder), kind: matches[0].kind, evejsVersion: matches[0].evejsVersion };
  if (matches.length === 0) {
    throw refusal("TARGET_MISSING", `No folder under ${ownerParent} is ${expectedEvejsVersion ? `an EveJS ${expectedEvejsVersion} ` : ""}last-updated LU folder or new named folder with a readable config/version.json. Name the folder to update.`);
  }
  throw refusal("TARGET_AMBIGUOUS", `More than one folder matches: ${matches.map((match) => match.folder).join(", ")}. Name the one to update.`);
}

/**
 * rewriteLinuxConfRepo({ installRoot, refuseInside?, ownerParent? }) -> { changed, line }
 * installRoot: the NEW folder (absolute, existing); the conf is installRoot/.evejs-linux.conf.
 * Protection is checked on the name as given before existence, so a protected folder that is gone
 * (the old play folder was removed on purpose) says CONF_PROTECTED, not "does not exist".
 */
function rewriteLinuxConfRepo({ installRoot, refuseInside = PROTECTED_FOLDERS, ownerParent = OWNER_PARENT } = {}) {
  if (typeof installRoot !== "string" || !path.isAbsolute(installRoot)) throw refusal("CONF_ROOT", "The install folder must be an absolute path.");
  assertNotProtected(path.resolve(installRoot), installRoot, refuseInside, "CONF_PROTECTED", { ownerParent });
  let root;
  try {
    root = fs.realpathSync.native(installRoot);
  } catch {
    throw refusal("CONF_ROOT", `The install folder does not exist: ${installRoot}`);
  }
  assertNotProtected(root, installRoot, refuseInside, "CONF_PROTECTED", { ownerParent });
  // The new named folder's own install step only writes a folder whose config/version.json holds
  // the version its name declares; a copy of another EveJS tree is refused, not re-homed.
  const named = PLAY_FOLDER_NAME.exec(path.basename(root));
  if (named) {
    const actual = readEvejsVersion(root);
    if (actual !== named[1]) {
      throw refusal("CONF_VERSION", `${root} is named for EveJS ${named[1]}, but its config/version.json ${actual ? `says EveJS ${actual}` : "is missing or unreadable"}. Nothing was changed.`);
    }
  }
  const file = path.join(root, CONF_NAME);
  const item = fs.lstatSync(file, { throwIfNoEntry: false });
  if (!item || !item.isFile()) throw refusal("CONF_MISSING", `${CONF_NAME} is missing in ${root}.`);
  const text = fs.readFileSync(file, "utf8");
  const lines = text.split("\n");
  const at = lines.map((line, i) => (line.startsWith("EVEJS_REPO=") ? i : -1)).filter((i) => i >= 0);
  if (at.length !== 1) throw refusal("CONF_LINE", `${CONF_NAME} must hold exactly one EVEJS_REPO= line (found ${at.length}).`);
  const line = `EVEJS_REPO=${shellQuote(root)}`;
  if (lines[at[0]] === line) return { changed: false, line };
  lines[at[0]] = line;
  const tmp = `${file}.lu-update-tmp-${process.pid}`;
  fs.writeFileSync(tmp, lines.join("\n"), { mode: item.mode & 0o777, flush: true });
  fs.chmodSync(tmp, item.mode & 0o777);
  fs.renameSync(tmp, file);
  return { changed: true, line };
}

module.exports = {
  CONF_NAME, OWNER_PARENT, PLAY_FOLDER_NAME, PROTECTED_FOLDERS, OWNER_OLD_FOLDERS,
  assertNotProtected, folderKind, insideOwnerPlayTree, protectedFolders, readEvejsVersion,
  resolveTarget, shellQuote, rewriteLinuxConfRepo,
};
