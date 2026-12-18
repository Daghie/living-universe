"use strict";

// Builds an LU release package folder (kit step P2): git archive + the Standard Market carry-along file
// + the version stamp + a file-count check. Nothing is uploaded and nothing outside --out is written.
//
//   node tools/lu-update/make-package.js --source <git checkout> --commit <40-hex> --out <NEW folder>
//        --release <yymmdd.n> --bundle <n> --standard-market <folder with market.sqlite + SHA256SUMS>
//        [--expect-sha <64 hex>]
//
// Order (the carry file goes in BEFORE the stamp and the file count, so the count includes it):
//   1. the carry folder must verify (file present, SHA256SUMS well formed, SHA matches, pinned SHA if given);
//      else RED: exit 1, nothing is built;
//   2. git archive <commit> into --out; the release's update policy must say requireStandardMarket;
//   3. the carry file + SHA256SUMS are copied in and re-verified IN the package;
//   4. the stamp is written;
//   5. file count: files in the folder == files in the archive + 2 (carry) + 1 (stamp); else RED.
//
// The sealed file is never copied into a git tree; --source is only read.

const { execFileSync, spawnSync } = require("node:child_process");
const fs = require("node:fs");
const path = require("node:path");
const standardMarket = require("./standardMarket.js");

function fail(message) {
  const error = new Error(message);
  error.red = true;
  throw error;
}

function countFiles(dir) {
  let n = 0;
  const walk = (d) => {
    for (const e of fs.readdirSync(d, { withFileTypes: true })) {
      if (e.isDirectory()) walk(path.join(d, e.name));
      else n += 1;
    }
  };
  walk(dir);
  return n;
}

function archiveFileCount(source, commit) {
  const git = spawnSync("git", ["-C", source, "archive", "--format=tar", commit], { maxBuffer: 1 << 30 });
  if (git.status !== 0) fail(`git archive failed: ${String(git.stderr)}`);
  const tar = spawnSync("tar", ["-t"], { input: git.stdout, maxBuffer: 1 << 28 });
  if (tar.status !== 0) fail(`tar -t failed: ${String(tar.stderr)}`);
  return String(tar.stdout).split("\n").filter((l) => l && !l.endsWith("/")).length;
}

function makePackage({ source, commit, out, release, bundle, standardMarketDir, expectSha = null }) {
  if (!/^[0-9a-f]{40}$/.test(String(commit || ""))) fail("--commit must be a full 40-character commit.");
  if (!release || !/^\d+$/.test(String(bundle))) fail("--release and --bundle are required.");
  if (!source || !out || !standardMarketDir) fail("--source, --out and --standard-market are required.");
  // 1. RED before any work when the carry file is absent or wrong.
  const carry = standardMarket.verifyFolder(path.resolve(standardMarketDir), { expectSha });
  if (!carry.ok) fail(`${carry.code}: ${carry.message}`);

  if (fs.existsSync(out) && fs.readdirSync(out).length) fail(`--out must be a new or empty folder: ${out}`);
  const expectedArchive = archiveFileCount(source, commit);
  fs.mkdirSync(out, { recursive: true });
  // 2. git archive -> tar -x
  const archive = spawnSync("sh", ["-c", 'git -C "$1" archive --format=tar "$2" | tar -x -C "$3"', "sh", source, commit, out], { encoding: "utf8" });
  if (archive.status !== 0) fail(`git archive | tar failed: ${archive.stderr}`);
  const policyFile = path.join(out, "tools", "Updater", "update-policy.json");
  let policy;
  try { policy = JSON.parse(fs.readFileSync(policyFile, "utf8")); } catch (e) { fail(`The release has no readable update policy (${policyFile}).`); }
  if (policy[standardMarket.POLICY_FLAG] !== true) {
    fail(`The release's update-policy.json does not set "${standardMarket.POLICY_FLAG}": true, so an update would not check the Standard Market. Refusing to build.`);
  }
  // 3. carry file BEFORE stamp and count
  const dest = path.join(out, ...standardMarket.STANDARD_MARKET_DIR_REL.split("/"));
  fs.mkdirSync(dest, { recursive: true });
  fs.copyFileSync(carry.file, path.join(dest, standardMarket.FILE_NAME));
  fs.copyFileSync(carry.sums, path.join(dest, standardMarket.SUMS_NAME));
  // The seal is read-only (0400): a package copy that kept the mode would become a read-only live market.
  for (const name of [standardMarket.FILE_NAME, standardMarket.SUMS_NAME]) fs.chmodSync(path.join(dest, name), 0o644);
  const inPackage = standardMarket.verifyCarry(out, { expectSha });
  if (!inPackage.ok) fail(`${inPackage.code}: ${inPackage.message}`);
  // 4. stamp
  execFileSync(process.execPath, [path.join(__dirname, "stamp.js"), "write", "--release", String(release), "--bundle", String(bundle), "--commit", commit, "--root", out], { stdio: "pipe" });
  // 5. file count: archive + 2 carry + 1 stamp
  const have = countFiles(out);
  const want = expectedArchive + 2 + 1;
  if (have !== want) fail(`File count mismatch: the package has ${have} files, expected ${want} (archive ${expectedArchive} + 2 Standard Market + 1 stamp).`);
  return { out, files: have, sha256: inPackage.sha256 };
}

function parseArgs(argv) {
  const out = {};
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i].startsWith("--")) out[argv[i].slice(2)] = argv[++i];
  }
  return out;
}

if (require.main === module) {
  const a = parseArgs(process.argv.slice(2));
  try {
    const r = makePackage({ source: a.source, commit: a.commit, out: a.out, release: a.release, bundle: a.bundle, standardMarketDir: a["standard-market"], expectSha: a["expect-sha"] || null });
    process.stdout.write(`Package ready: ${r.out} (${r.files} files, Standard Market ${r.sha256})\n`);
  } catch (error) {
    process.stderr.write(`RED: ${error.message}\n`);
    process.exitCode = 1;
  }
}

module.exports = { makePackage, countFiles };
