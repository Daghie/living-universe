"use strict";

// LU Standard Market carry-along (owner 17 Dec 2026): the sealed market.sqlite ships INSIDE release
// packages (never git). Fixture file + its own SHA only; the real seal is never touched.
// Rows: verify (SM1-SM3), copy-if-SHA (SM4-SM6), make-package (SM7-SM11), update/dry-run refusal (SM12-SM13),
// release asset (SM14-SM15), policy flag + gitignore (SM16).

const test = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");
const { spawnSync } = require("node:child_process");

const F = require("./helpers/luUpdateP5Fakes");
const { abs, writeFile, makeInstall, makePackage, fakeDeps, nextNow } = F;
const repoRoot = path.join(__dirname, "..", "..");
const sm = require(path.join(repoRoot, "tools/lu-update/standardMarket.js"));
const { makePackage: buildPackage, countFiles } = require(path.join(repoRoot, "tools/lu-update/make-package.js"));
const { makeAsset } = require(path.join(repoRoot, "tools/standard-market/make-release-asset.js"));
const update = require(path.join(repoRoot, "tools/lu-update/update.js"));

const sha = (buf) => crypto.createHash("sha256").update(buf).digest("hex");
const FIXTURE = Buffer.from("SQLite format 3\0 fixture standard market, not the real seal\n".repeat(200));
const FIXTURE_SHA = sha(FIXTURE);

function tmp(t, name) {
  const dir = fs.mkdtempSync(path.join(process.env.LU_TEST_TMP || require("node:os").tmpdir(), `lu-sm-${name}-`));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

// A folder holding market.sqlite + SHA256SUMS (the form the sealed seal/ has).
function carryFolder(t, { bytes = FIXTURE, sums, omitFile = false, omitSums = false } = {}) {
  const dir = tmp(t, "carry");
  if (!omitFile) fs.writeFileSync(path.join(dir, "market.sqlite"), bytes);
  if (!omitSums) fs.writeFileSync(path.join(dir, "SHA256SUMS"), sums === undefined ? `${sha(bytes)}  market.sqlite\n` : sums);
  return dir;
}

// A root that has the carry in its release place.
function rootWithCarry(t, opts) {
  const root = tmp(t, "root");
  const dest = path.join(root, ...sm.STANDARD_MARKET_DIR_REL.split("/"));
  fs.mkdirSync(dest, { recursive: true });
  const src = carryFolder(t, opts);
  for (const n of fs.readdirSync(src)) fs.copyFileSync(path.join(src, n), path.join(dest, n));
  return root;
}

test("SM1: a matching file + SHA256SUMS verifies", (t) => {
  const r = sm.verifyCarry(rootWithCarry(t));
  assert.equal(r.ok, true);
  assert.equal(r.sha256, FIXTURE_SHA);
});

test("SM2: missing file, missing sums, bad sums, wrong SHA, empty file are each RED with their own code", (t) => {
  assert.equal(sm.verifyCarry(tmp(t, "none")).code, "STANDARD_MARKET_MISSING");
  assert.equal(sm.verifyCarry(rootWithCarry(t, { omitSums: true })).code, "STANDARD_MARKET_SUMS_MISSING");
  assert.equal(sm.verifyCarry(rootWithCarry(t, { sums: "not a hash\n" })).code, "STANDARD_MARKET_SUMS_BAD");
  assert.equal(sm.verifyCarry(rootWithCarry(t, { sums: `${"0".repeat(64)}  market.sqlite\n` })).code, "STANDARD_MARKET_SHA_MISMATCH");
  assert.equal(sm.verifyCarry(rootWithCarry(t, { bytes: Buffer.alloc(0) })).code, "STANDARD_MARKET_EMPTY");
});

test("SM3: a pinned SHA that differs from SHA256SUMS is RED (a consistent but wrong file does not pass)", (t) => {
  const root = rootWithCarry(t);
  assert.equal(sm.verifyCarry(root, { expectSha: FIXTURE_SHA }).ok, true);
  assert.equal(sm.verifyCarry(root, { expectSha: "a".repeat(64) }).code, "STANDARD_MARKET_UNEXPECTED");
});

test("SM4: no market file -> the sealed file is copied in (hash-checked), no .partial left", (t) => {
  const root = rootWithCarry(t);
  const db = path.join(root, "externalservices/market-server/data/generated/market.sqlite");
  const r = sm.installIfMissing(root, db);
  assert.equal(r.action, "installed");
  assert.equal(sha(fs.readFileSync(db)), FIXTURE_SHA);
  assert.equal(fs.existsSync(`${db}.partial`), false);
});

test("SM5: an existing market file is never replaced", (t) => {
  const root = rootWithCarry(t);
  const db = path.join(root, "externalservices/market-server/data/generated/market.sqlite");
  fs.mkdirSync(path.dirname(db), { recursive: true });
  fs.writeFileSync(db, "players market");
  assert.equal(sm.installIfMissing(root, db).action, "kept");
  assert.equal(fs.readFileSync(db, "utf8"), "players market");
});

test("SM6: wrong SHA or no sealed file -> stop with a plain message, nothing written, never a seed build", (t) => {
  for (const opts of [{ sums: `${"0".repeat(64)}  market.sqlite\n` }, { omitFile: true }]) {
    const root = rootWithCarry(t, opts);
    const db = path.join(root, "externalservices/market-server/data/generated/market.sqlite");
    const r = sm.installIfMissing(root, db);
    assert.equal(r.ok, false);
    assert.match(r.message, /No market database .* LU does not build a market seed by itself/);
    assert.equal(fs.existsSync(db), false);
    assert.equal(fs.existsSync(`${db}.partial`), false);
  }
});

// ---- make-package -------------------------------------------------------------------------

function gitRepo(t, { policyFlag = true } = {}) {
  const dir = tmp(t, "repo");
  const git = (...a) => {
    const r = spawnSync("git", ["-C", dir, "-c", "user.name=t", "-c", "user.email=t@example.invalid", ...a], { encoding: "utf8" });
    assert.equal(r.status, 0, r.stderr);
    return r.stdout.trim();
  };
  git("init", "-q");
  const policy = { schema: "evejs.updater-policy.v1", ...(policyFlag ? { requireStandardMarket: true } : {}), keepTrees: ["_local"] };
  fs.mkdirSync(path.join(dir, "tools/Updater"), { recursive: true });
  fs.mkdirSync(path.join(dir, "config"), { recursive: true });
  fs.writeFileSync(path.join(dir, "tools/Updater/update-policy.json"), JSON.stringify(policy));
  fs.writeFileSync(path.join(dir, "config/version.json"), JSON.stringify({ evejsVersion: "261114.1" }));
  fs.writeFileSync(path.join(dir, "a.txt"), "a");
  fs.writeFileSync(path.join(dir, "b.txt"), "b");
  git("add", "-A");
  git("commit", "-q", "-m", "fixture");
  return { dir, commit: git("rev-parse", "HEAD") };
}

function build(t, repo, carryDir, extra = {}) {
  const out = path.join(tmp(t, "outparent"), "pkg");
  const args = { source: repo.dir, commit: repo.commit, out, release: "261218.1", bundle: 5, standardMarketDir: carryDir, ...extra };
  return { out, run: () => buildPackage(args) };
}

test("SM7: the package holds the carry file + SHA256SUMS, stamped, and the count includes them (4 archive + 2 carry + 1 stamp + 2 file list)", (t) => {
  const repo = gitRepo(t);
  const b = build(t, repo, carryFolder(t), { expectSha: FIXTURE_SHA });
  const r = b.run();
  assert.equal(r.files, 4 + 2 + 1 + 2);
  assert.equal(countFiles(b.out), 9);
  assert.equal(sm.verifyCarry(b.out).ok, true);
  assert.ok(fs.existsSync(path.join(b.out, "config/lu-version.json")));
});

test("SM8: no carry file -> RED, nothing is built", (t) => {
  const repo = gitRepo(t);
  const b = build(t, repo, carryFolder(t, { omitFile: true }));
  assert.throws(() => b.run(), /STANDARD_MARKET_MISSING/);
  assert.equal(fs.existsSync(b.out), false);
});

test("SM9: wrong SHA (sums disagree, or differs from the pinned SHA) -> RED, nothing is built", (t) => {
  const repo = gitRepo(t);
  const bad = build(t, repo, carryFolder(t, { sums: `${"0".repeat(64)}  market.sqlite\n` }));
  assert.throws(() => bad.run(), /STANDARD_MARKET_SHA_MISMATCH/);
  assert.equal(fs.existsSync(bad.out), false);
  const pinned = build(t, repo, carryFolder(t), { expectSha: "b".repeat(64) });
  assert.throws(() => pinned.run(), /STANDARD_MARKET_UNEXPECTED/);
  assert.equal(fs.existsSync(pinned.out), false);
});

test("SM10: a release whose update-policy lacks requireStandardMarket is refused (the check cannot be silently skipped)", (t) => {
  const repo = gitRepo(t, { policyFlag: false });
  assert.throws(() => build(t, repo, carryFolder(t)).run(), /requireStandardMarket/);
});

test("SM11: a --out that is not empty is refused", (t) => {
  const repo = gitRepo(t);
  const b = build(t, repo, carryFolder(t));
  fs.mkdirSync(b.out);
  fs.writeFileSync(path.join(b.out, "x"), "x");
  assert.throws(() => b.run(), /new or empty folder/);
});

// ---- update: the package is checked ---------------------------------------------------------

test("SM12: update refuses a package that requires the Standard Market and has no / a wrong carry file; nothing changes", async (t) => {
  const root = makeInstall(t);
  const pkg = makePackage(t, { standardMarket: false });
  const missing = await update.updateInstall(root, pkg, { yes: true, dryRun: true, deps: fakeDeps(), now: nextNow() });
  assert.equal(missing.ok, false);
  assert.equal(missing.refusals[0].code, "STANDARD_MARKET_MISSING");
  const dest = path.join(pkg, ...sm.STANDARD_MARKET_DIR_REL.split("/"));
  fs.mkdirSync(dest, { recursive: true });
  fs.writeFileSync(path.join(dest, "market.sqlite"), FIXTURE);
  fs.writeFileSync(path.join(dest, "SHA256SUMS"), `${"0".repeat(64)}  market.sqlite\n`);
  const wrong = await update.updateInstall(root, pkg, { yes: true, dryRun: true, deps: fakeDeps(), now: nextNow() });
  assert.equal(wrong.refusals[0].code, "STANDARD_MARKET_SHA_MISMATCH");
});

test("SM13: with a matching carry file the update plan accepts it and lists it as a program file (not drift, never deleted)", async (t) => {
  const root = makeInstall(t);
  const pkg = makePackage(t, { standardMarket: false });
  const dest = path.join(pkg, ...sm.STANDARD_MARKET_DIR_REL.split("/"));
  fs.mkdirSync(dest, { recursive: true });
  fs.writeFileSync(path.join(dest, "market.sqlite"), FIXTURE);
  fs.writeFileSync(path.join(dest, "SHA256SUMS"), `${FIXTURE_SHA}  market.sqlite\n`);
  const ok = await update.updateInstall(root, pkg, { yes: true, dryRun: true, deps: fakeDeps(), now: nextNow() });
  assert.equal(ok.ok, true, JSON.stringify(ok.refusals));
  const run = await update.updateInstall(root, pkg, { yes: true, deps: fakeDeps(), now: nextNow() });
  assert.equal(run.ok, true, JSON.stringify(run.refusals));
  const installed = path.join(root, ...sm.STANDARD_MARKET_DIR_REL.split("/"), "market.sqlite");
  assert.equal(sha(fs.readFileSync(installed)), FIXTURE_SHA);
  // A second update with the same package: the carry file is unchanged, not removed, not drift.
  const again = await update.updateInstall(root, pkg, { yes: true, dryRun: true, deps: fakeDeps(), now: nextNow() });
  assert.ok(fs.existsSync(installed));
  assert.ok(!JSON.stringify(again).includes("STANDARD_MARKET"), JSON.stringify(again.refusals));
});

// ---- release asset ----------------------------------------------------------------------------

test("SM14: the release asset is a .zst + SHA256 pair that round-trips to the sealed file's SHA", (t) => {
  const out = path.join(tmp(t, "assetparent"), "asset");
  const r = makeAsset({ standardMarketDir: carryFolder(t), out, expectSha: FIXTURE_SHA });
  assert.equal(r.rawSha, FIXTURE_SHA);
  const zstSha = sha(fs.readFileSync(path.join(out, "market.sqlite.zst")));
  assert.equal(fs.readFileSync(path.join(out, "market.sqlite.zst.sha256"), "utf8"), `${zstSha}  market.sqlite.zst\n`, "single-line sums, usable by sha256sum -c and by a plain compare");
  assert.equal(fs.readFileSync(path.join(out, "market.sqlite.sha256"), "utf8"), `${FIXTURE_SHA}  market.sqlite\n`);
  const d = spawnSync("zstd", ["-d", "-c", "-q", path.join(out, "market.sqlite.zst")], { maxBuffer: 1 << 28 });
  assert.equal(sha(d.stdout), FIXTURE_SHA);
});

test("SM15: the asset step is RED on a wrong SHA or a missing zstd, and leaves no asset", (t) => {
  const out1 = path.join(tmp(t, "assetparent"), "asset");
  assert.throws(() => makeAsset({ standardMarketDir: carryFolder(t, { sums: `${"0".repeat(64)}  market.sqlite\n` }), out: out1 }), /STANDARD_MARKET_SHA_MISMATCH/);
  assert.equal(fs.existsSync(out1), false);
  const out2 = path.join(tmp(t, "assetparent"), "asset");
  assert.throws(() => makeAsset({ standardMarketDir: carryFolder(t), out: out2, zstd: "zstd-not-installed-xyz" }), /zstd compress failed/);
  assert.equal(fs.existsSync(out2), false);
});

test("SM16: the real update-policy requires the Standard Market and git ignores the carry folder", () => {
  const policy = JSON.parse(fs.readFileSync(path.join(repoRoot, "tools/Updater/update-policy.json"), "utf8"));
  assert.equal(policy.requireStandardMarket, true);
  const r = spawnSync("git", ["-C", repoRoot, "check-ignore", "-q", `${sm.STANDARD_MARKET_DIR_REL}/market.sqlite`]);
  assert.equal(r.status, 0, "the sealed file must never be addable to git");
});

test("SM17: the data inventory (backup) leaves the carry file out; the player's market is still counted", (t) => {
  const inventory = require(path.join(repoRoot, "tools/lu-update/inventory.js"));
  const root = makeInstall(t);
  const dest = path.join(root, ...sm.STANDARD_MARKET_DIR_REL.split("/"));
  fs.mkdirSync(dest, { recursive: true });
  fs.writeFileSync(path.join(dest, "market.sqlite"), FIXTURE);
  fs.writeFileSync(path.join(dest, "SHA256SUMS"), `${FIXTURE_SHA}  market.sqlite\n`);
  const inv = inventory.buildInventory(root);
  const paths = inv.entries.map((e) => e.path);
  assert.ok(!paths.some((p) => p.includes("standard-market")), "carry file is not backed up as player data");
  assert.ok(paths.includes("externalservices/market-server/data/generated/market.sqlite"), "the player's market is still in the inventory");
});

test("SM18: the policy's **/*.sqlite keep glob does not swallow the carry file (it is a program file of the release)", () => {
  const fullTree = require(path.join(repoRoot, "tools/lu-update/fullTree.js"));
  const policy = fullTree.loadPolicy(repoRoot);
  assert.equal(fullTree.isKeptFile(policy, `${sm.STANDARD_MARKET_DIR_REL}/market.sqlite`), false);
  assert.equal(fullTree.isKeptFile(policy, "externalservices/market-server/data/generated/market.sqlite"), true);
  assert.equal(fullTree.isKeptFile(policy, "somewhere/else.sqlite"), true);
});

test("SM19: a zstd whose round trip returns other bytes makes the asset step RED (the round trip is really checked)", (t) => {
  const bin = path.join(tmp(t, "fakezstd"), "zstd");
  fs.writeFileSync(bin, "#!/bin/sh\ncase \"$*\" in *' -d '*) printf wrong-bytes;; *-t*) exit 0;; *) exec /usr/bin/zstd \"$@\";; esac\n", { mode: 0o755 });
  const out = path.join(tmp(t, "assetparent"), "asset");
  assert.throws(() => makeAsset({ standardMarketDir: carryFolder(t), out, zstd: bin }), /decompressed asset has SHA-256/);
  assert.equal(fs.existsSync(out), false);
});

test("SM20: the Linux launcher entry (standardMarket.js install) copies the sealed file once and exits 1 with a plain message when it cannot", (t) => {
  const run = (root, ...a) => spawnSync(process.execPath, [path.join(repoRoot, "tools/lu-update/standardMarket.js"), "install", "--root", root, ...a], { encoding: "utf8" });
  const good = rootWithCarry(t);
  const first = run(good);
  assert.equal(first.status, 0, first.stderr);
  assert.match(first.stdout, /Installed the LU Standard Market/);
  assert.equal(sha(fs.readFileSync(path.join(good, sm.DEFAULT_MARKET_DB_REL))), FIXTURE_SHA);
  assert.match(run(good).stdout, /already present, not replaced/);
  const bad = rootWithCarry(t, { sums: `${"0".repeat(64)}  market.sqlite\n` });
  const r = run(bad);
  assert.equal(r.status, 1);
  assert.match(r.stderr, /STANDARD_MARKET_SHA_MISMATCH.*LU does not build a market seed by itself/);
  assert.equal(fs.existsSync(path.join(bad, sm.DEFAULT_MARKET_DB_REL)), false);
});

test("SM21: the seal is 0400 - the package copy and the installed market are writable (no EACCES for the daemon)", (t) => {
  const seal = carryFolder(t);
  fs.chmodSync(path.join(seal, "market.sqlite"), 0o400);
  fs.chmodSync(path.join(seal, "SHA256SUMS"), 0o400);
  const repo = gitRepo(t);
  const b = build(t, repo, seal, { expectSha: FIXTURE_SHA });
  b.run();
  const carried = path.join(b.out, ...sm.STANDARD_MARKET_DIR_REL.split("/"), "market.sqlite");
  assert.ok((fs.statSync(carried).mode & 0o200) !== 0, "package copy is owner-writable");
  fs.chmodSync(carried, 0o400); // a read-only carry file (as in a package unpacked with its mode) must still install writable
  const db = path.join(b.out, "live", "market.sqlite");
  assert.equal(sm.installIfMissing(b.out, db).action, "installed");
  assert.ok((fs.statSync(db).mode & 0o200) !== 0, "installed market is owner-writable");
  fs.appendFileSync(db, "x"); // the daemon opens it read-write
});

test("SM22: the Windows launcher clears the read-only flag on the copy before moving it in", () => {
  const ps1 = fs.readFileSync(path.join(repoRoot, "tools/ServerStack/EnsureMarketServer.ps1"), "utf8").replace(/\r\n/g, "\n");
  assert.match(ps1, /Copy-Item -LiteralPath \$sealed -Destination \$partial\n\s*#[^\n]*\n\s*Set-ItemProperty -LiteralPath \$partial -Name IsReadOnly -Value \$false/);
});
