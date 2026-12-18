"use strict";

// The LU Standard Market carry-along file (owner, 17 Dec 2026).
//
// The sealed Standard Market (market.sqlite, about 120 MB) is too big for git, so it is NOT in the
// repository: a release package carries it at
//   externalservices/market-server/standard-market/market.sqlite   (+ SHA256SUMS beside it)
// It is an ordinary program file to the updater (it is not under a kept tree, so an update replaces it
// and never reads it as the player's market). LU never builds a generated market seed: a start with no
// market file copies this file in, but only when its SHA-256 matches SHA256SUMS; anything else stops
// with a plain message.
//
//   node tools/lu-update/standardMarket.js verify  --root <package or install> [--expect-sha <64 hex>]
//   node tools/lu-update/standardMarket.js install --root <install>             (copy-if-SHA, never replaces)
//
// Built-in modules only.

const crypto = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");

const STANDARD_MARKET_DIR_REL = "externalservices/market-server/standard-market";
const FILE_NAME = "market.sqlite";
const SUMS_NAME = "SHA256SUMS";
// Lower-case keys of the two carry files: they are program files to the updater (see fullTree.isKeptFile).
const CARRY_PROGRAM_KEYS = new Set([`${STANDARD_MARKET_DIR_REL}/${FILE_NAME}`, `${STANDARD_MARKET_DIR_REL}/${SUMS_NAME}`].map((p) => p.toLowerCase()));
const DEFAULT_MARKET_DB_REL = "externalservices/market-server/data/generated/market.sqlite";
// update-policy.json: `"requireStandardMarket": true` makes a package without a matching carry file refused.
const POLICY_FLAG = "requireStandardMarket";

function problem(code, message) {
  return { ok: false, code, message };
}

function dirOf(root) {
  return path.join(root, ...STANDARD_MARKET_DIR_REL.split("/"));
}

function sha256File(file) {
  const hash = crypto.createHash("sha256");
  const fd = fs.openSync(file, "r");
  try {
    const buffer = Buffer.allocUnsafe(1 << 20);
    for (;;) {
      const n = fs.readSync(fd, buffer, 0, buffer.length, null);
      if (n === 0) break;
      hash.update(buffer.subarray(0, n));
    }
  } finally {
    fs.closeSync(fd);
  }
  return hash.digest("hex");
}

// SHA256SUMS holds exactly one line: "<64 hex>  market.sqlite" (sha256sum format).
function parseSums(text) {
  const lines = String(text).replace(/\r\n/g, "\n").split("\n").filter((l) => l.trim() !== "");
  if (lines.length !== 1) return null;
  const m = /^([0-9a-fA-F]{64}) [ *]?market\.sqlite$/.exec(lines[0].trim());
  return m ? m[1].toLowerCase() : null;
}

// Checks <root>/externalservices/market-server/standard-market. Never silent: every failure has a code.
function verifyCarry(root, opts = {}) {
  return verifyFolder(dirOf(root), opts);
}

// The same check on a folder that holds market.sqlite + SHA256SUMS directly.
function verifyFolder(dir, { expectSha = null } = {}) {
  const file = path.join(dir, FILE_NAME);
  const sums = path.join(dir, SUMS_NAME);
  const fileStat = fs.lstatSync(file, { throwIfNoEntry: false });
  const sumsStat = fs.lstatSync(sums, { throwIfNoEntry: false });
  if (!fileStat || !fileStat.isFile()) {
    return problem("STANDARD_MARKET_MISSING", `The LU Standard Market file is missing: ${file}`);
  }
  if (!sumsStat || !sumsStat.isFile()) {
    return problem("STANDARD_MARKET_SUMS_MISSING", `The LU Standard Market has no ${SUMS_NAME}: ${sums}`);
  }
  if (fileStat.size === 0) return problem("STANDARD_MARKET_EMPTY", `The LU Standard Market file is empty: ${file}`);
  const expected = parseSums(fs.readFileSync(sums, "utf8"));
  if (!expected) {
    return problem("STANDARD_MARKET_SUMS_BAD", `${sums} must hold exactly one line "<sha256>  ${FILE_NAME}".`);
  }
  if (expectSha !== null && expected !== String(expectSha).toLowerCase()) {
    return problem("STANDARD_MARKET_UNEXPECTED", `${SUMS_NAME} names ${expected}, but ${String(expectSha).toLowerCase()} is the pinned Standard Market.`);
  }
  const actual = sha256File(file);
  if (actual !== expected) {
    return problem("STANDARD_MARKET_SHA_MISMATCH", `The LU Standard Market file has SHA-256 ${actual}, ${SUMS_NAME} says ${expected}.`);
  }
  return { ok: true, sha256: actual, size: fileStat.size, file, sums };
}

// Copy-if-SHA: the same rule as tools/ServerStack/EnsureMarketServer.ps1. An existing market file is
// never replaced. The copy goes beside the final path, is hashed, then renamed in, so an interrupted
// start never leaves a truncated market.sqlite that would count as an existing market.
function installIfMissing(root, dbAbs) {
  const target = dbAbs || path.join(root, ...DEFAULT_MARKET_DB_REL.split("/"));
  if (fs.lstatSync(target, { throwIfNoEntry: false })) return { ok: true, action: "kept", target };
  const carry = verifyCarry(root);
  if (!carry.ok) {
    return {
      ...carry,
      message: `No market database at ${target} and no usable LU Standard Market file. ${carry.message} Put the sealed Standard Market there, or your own market.sqlite at the market path. LU does not build a market seed by itself.`,
    };
  }
  fs.mkdirSync(path.dirname(target), { recursive: true });
  const partial = `${target}.partial`;
  fs.rmSync(partial, { force: true });
  fs.copyFileSync(carry.file, partial, fs.constants.COPYFILE_EXCL);
  // The seal is read-only (0400); the live market must be writable by the daemon.
  fs.chmodSync(partial, 0o644);
  if (sha256File(partial) !== carry.sha256) {
    fs.rmSync(partial, { force: true });
    return problem("STANDARD_MARKET_COPY_MISMATCH", "The copy of the LU Standard Market does not match its SHA256SUMS; nothing was installed.");
  }
  fs.renameSync(partial, target);
  return { ok: true, action: "installed", target, sha256: carry.sha256 };
}

function marketDbOf(root) {
  // Lazy: the inventory module is heavy and a package builder does not need it.
  return require("./inventory.js").marketSettings(root).dbAbs;
}

function parseArgs(argv) {
  const out = { _: [] };
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i].startsWith("--")) out[argv[i].slice(2)] = argv[i + 1] && !argv[i + 1].startsWith("--") ? argv[++i] : true;
    else out._.push(argv[i]);
  }
  return out;
}

function main(argv) {
  const args = parseArgs(argv);
  const root = path.resolve(typeof args.root === "string" ? args.root : path.resolve(__dirname, "..", ".."));
  const command = args._[0];
  if (command === "verify") {
    const r = verifyCarry(root, { expectSha: typeof args["expect-sha"] === "string" ? args["expect-sha"] : null });
    if (!r.ok) { process.stderr.write(`${r.code}: ${r.message}\n`); return 1; }
    process.stdout.write(`LU Standard Market OK: ${r.sha256} (${r.size} bytes)\n`);
    return 0;
  }
  if (command === "install") {
    const r = installIfMissing(root, marketDbOf(root));
    if (!r.ok) { process.stderr.write(`${r.code}: ${r.message}\n`); return 1; }
    process.stdout.write(r.action === "kept" ? `Market database already present, not replaced: ${r.target}\n` : `Installed the LU Standard Market (${r.sha256}) at ${r.target}\n`);
    return 0;
  }
  process.stderr.write("Usage: standardMarket.js verify|install --root <folder> [--expect-sha <sha256>]\n");
  return 2;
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
  STANDARD_MARKET_DIR_REL,
  FILE_NAME,
  SUMS_NAME,
  POLICY_FLAG,
  CARRY_PROGRAM_KEYS,
  DEFAULT_MARKET_DB_REL,
  sha256File,
  parseSums,
  verifyCarry,
  verifyFolder,
  installIfMissing,
};
