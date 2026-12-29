"use strict";

// The LU version stamp: config/lu-version.json (b23 update framework, spec s4.2, package P4).
//
//   { format: 1, luRelease, bundle, commit, evejsVersion, worldDataLevel }
//
// Every install path writes it. Today no install has one, so a missing stamp counts as bundle 0:
// such an install may be updated (the update writes its stamp), but it is never the target of a
// downgrade.
//
// Comparing versions: YYMMDD.N compares the date number, then N; x.y.z compares each part as a
// number. Two values in different formats are not compared; the stamps' bundle numbers decide.
//
// CLI (plain Node, Windows and Linux):
//   node tools/lu-update/stamp.js show  [--root <install>]
//   node tools/lu-update/stamp.js write [--root <install>] --release <YYMMDD.N|x.y.z> --bundle <n>
//                                       [--commit <sha>] [--world-level <n>]
// `write` takes evejsVersion from <install>/config/version.json and, unless --world-level is
// given, the world-data level from the migration steps this code ships.

const fs = require("node:fs");
const path = require("node:path");

const STAMP_FORMAT = 1;
const STAMP_RELATIVE_PATH = path.join("config", "lu-version.json");
const VERSION_RELATIVE_PATH = path.join("config", "version.json");
const REPO_ROOT = path.resolve(__dirname, "..", "..");

const DATE_VERSION = /^(\d{6})\.(\d+)$/;
const SEMVER_VERSION = /^(\d+)\.(\d+)\.(\d+)$/;

function parseVersion(value) {
  if (typeof value !== "string") return null;
  const text = value.trim();
  let match = DATE_VERSION.exec(text);
  if (match) return { format: "date", parts: [Number(match[1]), Number(match[2])] };
  match = SEMVER_VERSION.exec(text);
  if (match) return { format: "semver", parts: [Number(match[1]), Number(match[2]), Number(match[3])] };
  return null;
}

// -1, 0 or 1; null when either value is unparseable or the two use different formats.
function compareVersions(a, b) {
  const left = parseVersion(a);
  const right = parseVersion(b);
  if (!left || !right || left.format !== right.format) return null;
  for (let i = 0; i < left.parts.length; i += 1) {
    if (left.parts[i] !== right.parts[i]) return left.parts[i] < right.parts[i] ? -1 : 1;
  }
  return 0;
}

function sign(n) {
  return n < 0 ? -1 : n > 0 ? 1 : 0;
}

// Orders two stamps: luRelease when both use one format, else the bundle number.
function compareStamps(a, b) {
  const byRelease = compareVersions(a && a.luRelease, b && b.luRelease);
  if (byRelease !== null) return { order: byRelease, by: "luRelease" };
  return { order: sign(bundleOf(a) - bundleOf(b)), by: "bundle" };
}

function bundleOf(s) {
  return s && Number.isInteger(s.bundle) ? s.bundle : 0;
}

function isLevel(n) {
  return Number.isInteger(n) && n >= 0;
}

function validateStamp(s) {
  const problems = [];
  if (!s || typeof s !== "object") return ["the stamp is not an object"];
  if (s.format !== STAMP_FORMAT) problems.push(`format must be ${STAMP_FORMAT}`);
  if (!parseVersion(s.luRelease)) problems.push("luRelease must be YYMMDD.N or x.y.z");
  if (!Number.isInteger(s.bundle) || s.bundle < 0) problems.push("bundle must be a whole number, 0 or more");
  if (s.commit !== undefined && s.commit !== null && typeof s.commit !== "string") problems.push("commit must be text");
  if (typeof s.evejsVersion !== "string" || !s.evejsVersion.trim()) problems.push("evejsVersion is missing");
  if (!isLevel(s.worldDataLevel)) problems.push("worldDataLevel must be a whole number, 0 or more");
  return problems;
}

function readJson(file) {
  return JSON.parse(fs.readFileSync(file, "utf8").replace(/^﻿/, ""));
}

function readEvejsVersion(installRoot) {
  const file = path.join(installRoot, VERSION_RELATIVE_PATH);
  try {
    const value = readJson(file).evejsVersion;
    return typeof value === "string" ? value : null;
  } catch (error) {
    if (error.code === "ENOENT") return null;
    throw new Error(`${file} cannot be read: ${error.message}`);
  }
}

// What an install without a stamp counts as.
function missingStamp(evejsVersion = null) {
  return { format: STAMP_FORMAT, luRelease: null, bundle: 0, commit: null, evejsVersion, worldDataLevel: 0 };
}

// { present, path, stamp, liveEvejsVersion }. A missing file is bundle 0; a broken one is an
// error that names it. liveEvejsVersion is config/version.json now: a stock EveJS update replaces
// that file but not the stamp, so the live value is the installed EveJS version.
function readStamp(installRoot = REPO_ROOT) {
  const file = path.join(installRoot, STAMP_RELATIVE_PATH);
  let raw;
  try {
    raw = fs.readFileSync(file, "utf8");
  } catch (error) {
    if (error.code === "ENOENT") {
      const live = readEvejsVersion(installRoot);
      return { present: false, path: file, stamp: missingStamp(live), liveEvejsVersion: live };
    }
    throw error;
  }
  let parsed;
  try {
    parsed = JSON.parse(raw.replace(/^﻿/, ""));
  } catch (error) {
    throw new Error(`The LU version stamp ${file} is not valid JSON (${error.message}). Nothing was changed.`);
  }
  const problems = validateStamp(parsed);
  if (problems.length) throw new Error(`The LU version stamp ${file} is not valid: ${problems.join("; ")}. Nothing was changed.`);
  return { present: true, path: file, stamp: parsed, liveEvejsVersion: readEvejsVersion(installRoot) };
}

function buildStamp({ installRoot = REPO_ROOT, luRelease, bundle, commit = null, evejsVersion, worldDataLevel } = {}) {
  const level = worldDataLevel === undefined ? require("./worldLevel").codeWorldDataLevel() : worldDataLevel;
  return {
    format: STAMP_FORMAT,
    luRelease,
    bundle,
    commit,
    evejsVersion: evejsVersion === undefined ? readEvejsVersion(installRoot) : evejsVersion,
    worldDataLevel: level,
  };
}

// Validates, then writes through a temp file and a rename, so a reader never sees half a stamp.
function writeStamp(installRoot, s) {
  const problems = validateStamp(s);
  if (problems.length) throw new Error(`Refusing to write the LU version stamp: ${problems.join("; ")}.`);
  const file = path.join(installRoot, STAMP_RELATIVE_PATH);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.tmp-${process.pid}-${Date.now()}`;
  const body = {
    format: s.format,
    luRelease: s.luRelease,
    bundle: s.bundle,
    commit: s.commit === undefined ? null : s.commit,
    evejsVersion: s.evejsVersion,
    worldDataLevel: s.worldDataLevel,
  };
  try {
    fs.writeFileSync(tmp, `${JSON.stringify(body, null, 2)}\n`);
    fs.renameSync(tmp, file);
  } catch (error) {
    fs.rmSync(tmp, { force: true });
    throw error;
  }
  return file;
}

// Whether an install may take a package (spec s4.6 "Compatibility").
//   installed: readStamp() result, or a bare stamp
//   pkg:       the package's stamp (null when it has none)
//   worldLevel: the installed world's level (readWorldLevel().level)
//   liveEvejsVersion: the install's config/version.json value; defaults to what readStamp() read.
//     It, not the stamp, is the installed EveJS version.
// Returns { ok, action: "update" | "repair" | null, writesStamp, order, reasons, notes,
//           stampMismatch }. stampMismatch: the stamp names another EveJS than the install runs
// (the update rewrites the stamp, so it is reported in notes, not refused).
function checkUpdateCompatibility({ installed, pkg, worldLevel = 0, liveEvejsVersion } = {}) {
  const current = installed && installed.stamp ? installed.stamp : installed || missingStamp();
  const present = installed && installed.stamp ? installed.present !== false : Boolean(installed);
  const live = liveEvejsVersion !== undefined ? liveEvejsVersion
    : installed && installed.liveEvejsVersion !== undefined ? installed.liveEvejsVersion : null;
  const evejs = live || current.evejsVersion || null;
  const stampMismatch = Boolean(present && live && current.evejsVersion && current.evejsVersion !== live);
  const notes = stampMismatch
    ? [`The LU stamp says EveJS ${current.evejsVersion}, but config/version.json says EveJS ${live}; using ${live}.`]
    : [];
  const reasons = [];
  if (!pkg || validateStamp(pkg).length) {
    const why = pkg ? validateStamp(pkg).join("; ") : "it has no LU version stamp";
    return { ok: false, action: null, writesStamp: false, order: null, reasons: [`The package cannot be used: ${why}.`], notes, stampMismatch };
  }
  if (evejs && pkg.evejsVersion !== evejs) {
    reasons.push(`The package is for EveJS ${pkg.evejsVersion}, this install runs EveJS ${evejs}.`);
  }
  const order = compareStamps(current, pkg);
  if (present && order.order > 0) {
    reasons.push(`The package is older than this install (compared by ${order.by}). Use undo-update or restore to go back.`);
  }
  if (!isLevel(worldLevel)) reasons.push("The world-data level could not be read.");
  else if (worldLevel > pkg.worldDataLevel) {
    reasons.push(`The world is at world-data level ${worldLevel}; the package understands only up to level ${pkg.worldDataLevel}.`);
  }
  const ok = reasons.length === 0;
  return {
    ok,
    action: ok ? (present && order.order === 0 ? "repair" : "update") : null,
    writesStamp: ok,
    order,
    reasons,
    notes,
    stampMismatch,
  };
}

function parseArgs(argv) {
  const out = { _: [] };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg.startsWith("--")) {
      const key = arg.slice(2);
      const next = argv[i + 1];
      if (next === undefined || next.startsWith("--")) out[key] = true;
      else { out[key] = next; i += 1; }
    } else out._.push(arg);
  }
  return out;
}

function wholeNumber(value, name) {
  if (value === undefined || value === true) throw new Error(`--${name} is required.`);
  if (!/^\d+$/.test(String(value))) throw new Error(`--${name} must be a whole number, 0 or more.`);
  return Number(value);
}

function main(argv) {
  const args = parseArgs(argv);
  const root = path.resolve(typeof args.root === "string" ? args.root : REPO_ROOT);
  const command = args._[0] || "show";
  if (command === "show") {
    const found = readStamp(root);
    process.stdout.write(`${JSON.stringify({ present: found.present, path: found.path, ...found.stamp }, null, 2)}\n`);
    return 0;
  }
  if (command === "write") {
    const s = buildStamp({
      installRoot: root,
      luRelease: typeof args.release === "string" ? args.release : undefined,
      bundle: wholeNumber(args.bundle, "bundle"),
      commit: typeof args.commit === "string" ? args.commit : null,
      worldDataLevel: args["world-level"] === undefined ? undefined : wholeNumber(args["world-level"], "world-level"),
    });
    const file = writeStamp(root, s);
    process.stdout.write(`Wrote ${file}: LU ${s.luRelease}, bundle ${s.bundle}, world-data level ${s.worldDataLevel}.\n`);
    return 0;
  }
  throw new Error(`Unknown command "${command}". Use show or write.`);
}

if (require.main === module) {
  try {
    process.exitCode = main(process.argv.slice(2));
  } catch (error) {
    process.stderr.write(`${error.message}\n`);
    process.exitCode = 1;
  }
}

module.exports = {
  STAMP_FORMAT,
  STAMP_RELATIVE_PATH,
  parseVersion,
  compareVersions,
  compareStamps,
  validateStamp,
  missingStamp,
  readStamp,
  readEvejsVersion,
  buildStamp,
  writeStamp,
  checkUpdateCompatibility,
};
