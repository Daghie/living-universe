"use strict";

const fs = require("node:fs");
const path = require("node:path");
const crypto = require("node:crypto");
const { assertInstall, assertOwned } = require("./isolated-paths");

const NAME = "better-sqlite3";
const sha256 = (bytes) => crypto.createHash("sha256").update(bytes).digest("hex");

function regularFile(run, install, relative) {
  const base = path.resolve(install), file = path.join(base, relative);
  assertOwned(run, file);
  for (let current = file; current !== base; current = path.dirname(current)) {
    if (fs.lstatSync(current).isSymbolicLink()) throw new Error(`Linked native-addon input: ${current}`);
  }
  if (!fs.lstatSync(file).isFile()) throw new Error(`Missing native-addon file: ${file}`);
  return file;
}

function identity(run, install) {
  assertInstall(run, install);
  const manifestFile = regularFile(run, install, "server/package.json");
  const lockFile = regularFile(run, install, "server/package-lock.json");
  const installedFile = regularFile(run, install, `server/node_modules/${NAME}/package.json`);
  const original = fs.readFileSync(manifestFile);
  const manifest = JSON.parse(original), lock = JSON.parse(fs.readFileSync(lockFile));
  const installed = JSON.parse(fs.readFileSync(installedFile));
  const dependency = manifest.dependencies && manifest.dependencies[NAME];
  const entry = lock.packages && lock.packages[`node_modules/${NAME}`];
  if (typeof dependency !== "string" || dependency.startsWith("npm:") || !entry || entry.link ||
      !/^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/.test(entry.version || "") ||
      installed.name !== NAME || installed.version !== entry.version || (entry.name && entry.name !== NAME)) {
    throw new Error("Isolated SQLite package does not match its captured lock identity");
  }
  const url = new URL(entry.resolved || "");
  if (url.origin !== "https://registry.npmjs.org" || url.pathname !== `/${NAME}/-/${NAME}-${entry.version}.tgz` ||
      url.username || url.password || url.search || url.hash ||
      !/^sha512-[A-Za-z0-9+/]{86}==$/.test(entry.integrity || "")) {
    throw new Error("Isolated SQLite needs its registry URL and SHA-512 lock integrity");
  }
  return { manifestFile, original, manifest, entry, lockSha256: sha256(fs.readFileSync(lockFile)), installedManifestSha256: sha256(fs.readFileSync(installedFile)) };
}

// npm12's allowScripts gate is independent of ignore-scripts=false. Approve
// only this locked native addon in the generated manifest, never in Source or
// user/global config. Older npm ignores the field and still uses the rebuild.
function approveIsolatedSqlite(run, install) {
  const info = identity(run, install);
  const policy = info.manifest.allowScripts === undefined ? {} : info.manifest.allowScripts;
  if (!policy || typeof policy !== "object" || Array.isArray(policy) ||
      Object.values(policy).some((value) => typeof value !== "boolean")) {
    throw new Error("Malformed isolated install-script policy");
  }
  // Refuse any SQLite-specific denial conservatively rather than implement a
  // second npm semver matcher. Unrelated denials/approvals remain unchanged.
  if (Object.entries(policy).some(([key, value]) => value === false &&
      (/^better-sqlite3(?:@|$)/.test(key) || key === info.entry.resolved))) {
    throw new Error("Isolated SQLite install script is explicitly denied");
  }
  const approval = `${NAME}@${info.entry.version}`;
  let approved = info.original;
  if (policy[approval] !== true) {
    info.manifest.allowScripts = { ...policy, [approval]: true };
    const eol = info.original.includes(Buffer.from("\r\n")) ? "\r\n" : "\n";
    approved = Buffer.from(JSON.stringify(info.manifest, null, 2).replace(/\n/g, eol) + eol);
    const temporary = info.manifestFile + ".native-addon.tmp";
    fs.writeFileSync(temporary, approved, { flag: "wx" });
    fs.renameSync(temporary, info.manifestFile);
  }
  return { package: NAME, version: info.entry.version, approval, resolved: info.entry.resolved, integrity: info.entry.integrity,
    lockSha256: info.lockSha256, installedManifestSha256: info.installedManifestSha256,
    originalManifestSha256: sha256(info.original), approvedManifestSha256: sha256(approved),
    generatedOnly: true, policyScope: "Preserves manifest policy; no lower .npmrc allowlist is copied or broadened" };
}

function probeIsolatedSqlite(run, install) {
  const info = identity(run, install);
  const Database = require(path.resolve(install, "server/node_modules", NAME));
  // Requiring better-sqlite3 alone does not load its native binding.
  const db = new Database(":memory:");
  try {
    if (db.prepare("SELECT 1 AS ready").get().ready !== 1) throw new Error("Isolated SQLite probe returned no result");
  } finally { db.close(); }
  return { package: NAME, version: info.entry.version, nodeABI: process.versions.modules, platform: process.platform, ready: true };
}

if (require.main === module) {
  try {
    const [mode, run, install, ...extra] = process.argv.slice(2);
    if (mode !== "--probe" || !run || !install || extra.length) throw new Error("Use --probe <marked-run> <install>");
    console.log(JSON.stringify(probeIsolatedSqlite(path.resolve(run), path.resolve(install))));
  } catch (error) { console.error(error.stack); process.exitCode = 1; }
}

module.exports = { approveIsolatedSqlite, probeIsolatedSqlite };
