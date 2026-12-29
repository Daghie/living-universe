"use strict";

// fw5 piece G: the prebuilt market binary (DESIGN-update-5min-20261215.md sec 3 row G).
// Bite rows G1-G8, each with its named mutant run red by the mutant script before this file
// went green (mutant logs: test-tmp/fw5/fw5-prebuilt-market-mut.log; r2 rows G7/G8 in
// test-tmp/fw5/fw5-prebuilt-market-r2-mut.log, review findings 1+2). Fixture installs in
// temp folders only; no Rust binary is executed (the capability probe runs at the explicit
// runBinary seam, exactly like the suites model checkWriterBaseline's probe).

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const repoRoot = path.join(__dirname, "..", "..");
const marketProgram = require(path.join(repoRoot, "tools", "lu-update", "marketProgram.js"));
const prebuilt = require(path.join(repoRoot, "tools", "lu-update", "prebuiltMarket.js"));
const update = require(path.join(repoRoot, "tools", "lu-update", "update.js"));
const F = require("./helpers/luUpdateP5Fakes");

const MS = "externalservices/market-server";
const NATIVE = `${MS}/target/release/market-server`;
const NATIVE_RECEIPT = `${MS}/target/release/market-server.lu-build.json`;
const DIGEST_DIR = (root, digest) => path.join(marketProgram.linuxRuntimeRoot(root), "market-builds", digest.toLowerCase());

const capable = () => ({ status: 0, stdout: JSON.stringify({ protocol: 1, ownerRole: "market",
  commitFence: "sqlite-commit-hook", replacement: "refuse-existing" }) });
const unfenced = () => ({ status: 0, stdout: JSON.stringify({ protocol: 1, ownerRole: "market",
  commitFence: "sqlite-commit-hook", replacement: "allow-existing" }) });

/** A release package whose market sources changed, carrying a prebuilt binary + manifest for
 *  exactly those sources. opts: { binary, digest, sha, platform, arch } forge the manifest. */
function prebuiltPackage(t, opts = {}) {
  const pkg = F.makePackage(t, { marketSource: true });
  const digest = marketProgram.sourceDigest(pkg);
  const binaryRel = `prebuilt/market/linux-${opts.arch || process.arch}/market-server`;
  F.writeFile(pkg, binaryRel, opts.binary || "PREBUILT-ELF\n");
  const sha = F.sha(path.join(pkg, ...binaryRel.split("/")));
  const entry = { platform: opts.platform || "linux", arch: opts.arch || process.arch,
    sourceDigest: opts.digest || digest, binary: binaryRel, sha256: opts.sha || sha };
  F.writeFile(pkg, "prebuilt/manifest.json", JSON.stringify({
    schema: "lu-prebuilt.v1", release: "261114.1", commit: "b".repeat(40), nodeModules: [], market: [entry],
  }, null, 2) + "\n");
  return { pkg, digest, sha, entry, binaryRel };
}

function rewriteManifest(pkg, mutate) {
  const file = path.join(pkg, "prebuilt", "manifest.json");
  const manifest = JSON.parse(fs.readFileSync(file, "utf8"));
  mutate(manifest);
  fs.writeFileSync(file, JSON.stringify(manifest, null, 2) + "\n");
}

/** The flow applied the release's files before step 4c; mirror that for the market sources. */
function syncMarketSources(root, pkg) {
  for (const input of marketProgram.buildInputs(pkg)) {
    F.writeFile(root, `${MS}/${input.path}`, fs.readFileSync(input.abs));
  }
}

function minimalBackup(t, root) {
  const dir = path.join(root, "_backup", "lu-data", "2026-12-15_120000-pre-update");
  fs.mkdirSync(path.join(dir, "program"), { recursive: true });
  fs.writeFileSync(path.join(dir, "program.json"), JSON.stringify({ format: 1, createdAt: new Date().toISOString(),
    from: {}, to: {}, files: [], created: [], modules: [], committed: false }, null, 2) + "\n");
  return dir;
}

/** A launcher-prepared install: the helper's market-builds folder already exists (fw5 G r3: the
 *  install writes the compat cache only into a market-builds folder that is already there). */
function launcherReady(root) {
  fs.mkdirSync(path.join(marketProgram.linuxRuntimeRoot(root), "market-builds"), { recursive: true });
}

function withOldNative(root) {
  F.writeFile(root, NATIVE, "OLD-ELF\n");
  F.writeFile(root, NATIVE_RECEIPT, JSON.stringify({ schema: "lu.market-build.v1", repo: root, stale: true }, null, 2) + "\n");
}

function install(root, pkg, entry, backupPath, extra = {}) {
  return prebuilt.installPrebuiltMarket({ installRoot: root, packageRoot: pkg, entry, backupPath,
    platform: "linux", runBinary: capable, ...extra });
}

test("G1: a prebuilt entry built from other sources is no match, and the update stays on the full class", (t) => {
  const { pkg } = prebuiltPackage(t);
  rewriteManifest(pkg, (m) => { m.market[0].sourceDigest = "0".repeat(64); });
  const match = prebuilt.matchPrebuiltMarket({ packageRoot: pkg, platform: "linux", arch: process.arch });
  assert.equal(match.ok, false);
  assert.equal(match.damaged, undefined, "a foreign digest is a no-match, not a damaged release");
  assert.equal(match.code, "PREBUILT_MARKET_ABSENT");
  assert.match(match.reason, /built from other sources/);
  // The install hook answers the same no-match with today's rebuild advice, before any write.
  const root = F.makeInstall(t);
  const r = install(root, pkg, null, minimalBackup(t, root));
  assert.equal(r.ok, false);
  assert.equal(r.code, "PREBUILT_MARKET_ABSENT");
  assert.match(r.next, /Rebuild it before starting the market/);
  assert.equal(fs.existsSync(path.join(root, NATIVE)), false, "no native binary was placed");
});

test("G2: a prebuilt binary whose sha256 differs from the manifest refuses the update before any write", (t) => {
  const { pkg } = prebuiltPackage(t);
  rewriteManifest(pkg, (m) => { m.market[0].sha256 = "1".repeat(64); });
  const match = prebuilt.matchPrebuiltMarket({ packageRoot: pkg, platform: "linux", arch: process.arch });
  assert.equal(match.ok, false);
  assert.equal(match.damaged, true, "the manifest lies about its own file");
  assert.equal(match.code, "PREBUILT_MARKET_DAMAGED");
  const root = F.makeInstall(t);
  syncMarketSources(root, pkg);
  const backupPath = minimalBackup(t, root);
  const before = fs.readFileSync(path.join(backupPath, "program.json"));
  const r = install(root, pkg, match.entry, backupPath);
  assert.equal(r.ok, false);
  assert.equal(r.code, "PREBUILT_MARKET_DAMAGED");
  assert.equal(fs.existsSync(path.join(root, NATIVE)), false, "no native binary was placed");
  assert.deepEqual(fs.readFileSync(path.join(backupPath, "program.json")), before, "the backup's program part is untouched");
  assert.equal(fs.existsSync(DIGEST_DIR(root, marketProgram.sourceDigest(pkg))), false, "no cache build was created");
});

test("G3: a prebuilt binary without LU writer fencing is refused before any write", (t) => {
  const { pkg, entry, digest } = prebuiltPackage(t);
  const root = F.makeInstall(t);
  syncMarketSources(root, pkg);
  const backupPath = minimalBackup(t, root);
  const before = fs.readFileSync(path.join(backupPath, "program.json"));
  const r = prebuilt.installPrebuiltMarket({ installRoot: root, packageRoot: pkg, entry, backupPath: backupPath,
    platform: "linux", runBinary: unfenced });
  assert.equal(r.ok, false, JSON.stringify(r));
  assert.equal(r.code, "PREBUILT_MARKET_NOT_FENCED");
  assert.equal(fs.existsSync(path.join(root, NATIVE)), false, "no native binary was placed");
  assert.deepEqual(fs.readFileSync(path.join(backupPath, "program.json")), before, "the backup's program part is untouched");
  assert.equal(fs.existsSync(DIGEST_DIR(root, digest)), false, "no cache build was created");
});

test("G4: after the prebuilt install the market program is verified and current with no rebuild, through the real checks", (t) => {
  const { pkg, entry, digest } = prebuiltPackage(t);
  const root = F.makeInstall(t);
  launcherReady(root);
  syncMarketSources(root, pkg);
  const r = install(root, pkg, entry, minimalBackup(t, root));
  assert.equal(r.ok, true, JSON.stringify(r));
  const baseline = marketProgram.checkWriterFenceBaseline(root, { platform: "linux", runBinary: capable });
  assert.equal(baseline.ok, true, JSON.stringify(baseline));
  assert.equal(baseline.state, "verified");
  assert.equal(baseline.how, "lu-native-receipt");
  const status = marketProgram.marketProgramStatus(root, { platform: "linux" });
  assert.equal(status.state, "current", status.lines.join(" "));
  assert.equal(status.how, "linux-launcher");
  // The cache receipt is the helper's own schema, field for field, so the launcher accepts it.
  const receipt = JSON.parse(fs.readFileSync(path.join(DIGEST_DIR(root, digest), "build.json"), "utf8"));
  assert.equal(receipt.schema, "evejs-linux-market-runtime/1");
  assert.equal(receipt.mode, "integrated-lu");
  assert.equal(receipt.marketProfile, `direct-lu-dev-v${JSON.parse(fs.readFileSync(path.join(root, "config", "version.json"), "utf8")).evejsVersion}-market`);
  assert.equal(receipt.sourceDigest, digest);
  assert.equal(receipt.binary, path.join(DIGEST_DIR(root, digest), "market-server"));
});

// A full LU install (the Linux Setup makes one): the folder's own helper says which name its
// launcher accepts. The lines are the helper's own (evejs-linux-lu-compat.py).
const NAME_1_24_1 = `        "marketProfile": f"lu-{stamp['luRelease']}-market",\n`; // v1.24.1, classify_lu_full_install
const NAME_1_24_3 = `        "marketProfile": "lu-full-install-market",\n`; // v1.24.3, classify_lu_full_install
const NAME_DIRECT = `        "marketProfile": f"direct-lu-dev-v{version}-market",\n`; // classify_direct_lu

/** The LU installer's record (install.js), a helper file unless helperLine is null, and no
 *  direct-deploy receipts unless direct. */
function fullInstall(t, root, helperLine, { direct = false } = {}) {
  if (!direct) fs.rmSync(path.join(root, "_local/living-universe-direct-deploy"), { recursive: true });
  F.writeFile(root, "_local/lu-install/install.json", JSON.stringify({ schema: "lu.full-install.v1",
    createdAt: "2026-12-01T00:00:00.000Z", sourceCommit: "a".repeat(40), luRelease: "261110.1", bundle: 22,
    evejsVersion: "261108.1" }, null, 2) + "\n");
  if (helperLine !== null) F.writeFile(root, ".evejs-linux-tools/evejs-linux-lu-compat.py", helperLine);
  t.after(() => fs.rmSync(marketProgram.linuxRuntimeRoot(root), { recursive: true, force: true }));
}

/** A folder prepared for the release `pkg`, its launcher's market-builds folder included. */
function preparedFullInstall(t, pkg, helperLine, opts) {
  const root = F.makeInstall(t);
  fullInstall(t, root, helperLine, opts);
  launcherReady(root);
  syncMarketSources(root, pkg);
  return root;
}

const cacheRecord = (root, digest) => JSON.parse(fs.readFileSync(path.join(DIGEST_DIR(root, digest), "build.json"), "utf8"));
const installedName = (t, pkg, entry, digest, root) => {
  const r = install(root, pkg, entry, minimalBackup(t, root));
  assert.equal(r.ok, true, JSON.stringify(r));
  const record = cacheRecord(root, digest);
  return [record.mode, record.marketProfile];
};

for (const [row, helperLine, name] of [
  ["R1a Setup v1.24.3", NAME_1_24_3, "lu-full-install-market"],
  ["R1b Setup v1.24.1", NAME_1_24_1, "lu-261114.1-market"], // the release being installed, not the folder's 261110.1
]) {
  test(`${row} folder: the launcher's record carries the name its own helper wants`, (t) => {
    const { pkg, entry, digest } = prebuiltPackage(t);
    const root = preparedFullInstall(t, pkg, helperLine);
    assert.deepEqual(installedName(t, pkg, entry, digest, root), ["integrated-lu", name]);
  });
}

test("R5 a full install that also has direct-deploy receipts: the installer's record wins, as in the helper", (t) => {
  const { pkg, entry, digest } = prebuiltPackage(t);
  const root = preparedFullInstall(t, pkg, NAME_1_24_3, { direct: true });
  assert.deepEqual(installedName(t, pkg, entry, digest, root), ["integrated-lu", "lu-full-install-market"]);
});

test("R6 a build v1.24.1 named after its release is kept under the v1.24.3 helper, not under v1.24.1", (t) => {
  const { pkg, entry, digest } = prebuiltPackage(t);
  const root = preparedFullInstall(t, pkg, NAME_1_24_3);
  const cache = DIGEST_DIR(root, digest);
  F.writeFile(cache, "market-server", "HELPER-ELF\n");
  fs.chmodSync(path.join(cache, "market-server"), 0o755);
  F.writeFile(cache, "build.json", JSON.stringify({ schema: "evejs-linux-market-runtime/1", repo: root,
    evejsVersion: "261108.1", mode: "integrated-lu", marketProfile: "lu-261110.1-market", sourceDigest: digest,
    binary: path.join(cache, "market-server"), binarySha256: F.sha(path.join(cache, "market-server")).toUpperCase() }));
  const before = fs.readFileSync(path.join(cache, "build.json"));
  const match = () => prebuilt.matchPrebuiltMarket({ packageRoot: pkg, installRoot: root, platform: "linux", deps: { runBinary: capable } });
  assert.equal(match().ok, true, JSON.stringify(match()));
  const r = install(root, pkg, entry, minimalBackup(t, root));
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.equal(r.record.created, false);
  assert.deepEqual(fs.readFileSync(path.join(cache, "build.json")), before);
  // v1.24.1 compares the name exactly, so for its folder the same record does not fit.
  F.writeFile(root, ".evejs-linux-tools/evejs-linux-lu-compat.py", NAME_1_24_1);
  assert.match(match().reason, /does not fit this install: mode\/profile differs/);
});

test("R7 an LU install record with no helper file: the current full-install name", (t) => {
  const { pkg, entry, digest } = prebuiltPackage(t);
  const root = preparedFullInstall(t, pkg, null);
  assert.deepEqual(installedName(t, pkg, entry, digest, root), ["integrated-lu", "lu-full-install-market"]);
});

test("a full install without the Setup: the program is placed and nothing is written for a launcher", (t) => {
  const { pkg, entry } = prebuiltPackage(t);
  const root = F.makeInstall(t);
  fullInstall(t, root, null);
  syncMarketSources(root, pkg);
  const r = install(root, pkg, entry, minimalBackup(t, root));
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.equal(r.cacheCreated, false);
  assert.equal(fs.existsSync(path.join(root, NATIVE)), true);
  assert.equal(fs.existsSync(marketProgram.linuxRuntimeRoot(root)), false);
});

test("a direct-deploy folder keeps its name, also with an install record beside a helper that knows neither LU name", (t) => {
  const { pkg, entry, digest } = prebuiltPackage(t);
  const plain = F.makeInstall(t);
  launcherReady(plain);
  syncMarketSources(plain, pkg);
  F.writeFile(plain, ".evejs-linux-tools/evejs-linux-lu-compat.py", NAME_DIRECT);
  assert.deepEqual(installedName(t, pkg, entry, digest, plain), ["integrated-lu", "direct-lu-dev-v261108.1-market"]);
  const both = preparedFullInstall(t, pkg, NAME_DIRECT, { direct: true });
  assert.deepEqual(installedName(t, pkg, entry, digest, both), ["integrated-lu", "direct-lu-dev-v261108.1-market"]);
});

test("G5: undo-update restores the old binary and receipt byte for byte; the created cache build is removed by the record", async (t) => {
  const { pkg, entry, digest } = prebuiltPackage(t);
  const root = F.makeInstall(t);
  withOldNative(root);
  launcherReady(root);
  const deps = F.fakeDeps();
  // fw5 join j1: the release `pkg` is now a fast-class update with the real G (its stand-in binary is no
  // executable); this row only needs an update's backup, so it runs a plain files-only release.
  const done = await update.updateInstall(root, F.makePackage(t), { deps, yes: true, now: F.nextNow() });
  assert.equal(done.ok, true, JSON.stringify(done.refusals));
  syncMarketSources(root, pkg); // the release's market sources, as the flow's apply step leaves them
  const oldBinary = fs.readFileSync(path.join(root, NATIVE));
  const oldReceipt = fs.readFileSync(path.join(root, NATIVE_RECEIPT));

  const r = install(root, pkg, entry, done.backup.path);
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.notEqual(fs.readFileSync(path.join(root, NATIVE)).toString(), oldBinary.toString(), "the new binary is in place");
  const record = JSON.parse(fs.readFileSync(path.join(done.backup.path, "program.json"), "utf8")).prebuiltMarket;
  assert.equal(record.digest, digest);
  assert.equal(record.dir, DIGEST_DIR(root, digest));
  assert.equal(record.created, true);
  assert.equal(record.oldBinary, NATIVE);
  assert.equal(record.oldReceipt, NATIVE_RECEIPT);

  const undo = await update.undoUpdate(root, { yes: true, deps, now: F.nextNow() });
  assert.equal(undo.ok, true, JSON.stringify(undo.refusals));
  assert.equal(fs.readFileSync(path.join(root, NATIVE)).toString(), oldBinary.toString(), "old binary byte-equal after undo");
  assert.equal(fs.readFileSync(path.join(root, NATIVE_RECEIPT)).toString(), oldReceipt.toString(), "old receipt byte-equal after undo");
  // fw5 join j1: piece C's undo now calls undoPrebuiltMarket itself, so the build is already gone;
  // a second explicit call is idempotent.
  assert.equal(fs.existsSync(DIGEST_DIR(root, digest)), false, "undo-update removed the cache build this update created");
  const removed = prebuilt.undoPrebuiltMarket(root, record);
  assert.equal(removed.ok, true, JSON.stringify(removed));
  assert.equal(fs.existsSync(DIGEST_DIR(root, digest)), false, "the cache build this update created is gone");
});

test("G5b: the created cache build is removed only while its receipt still matches the record; an operator's newer build stays", (t) => {
  const { pkg, entry, digest } = prebuiltPackage(t);
  const root = F.makeInstall(t);
  launcherReady(root);
  syncMarketSources(root, pkg);
  const r = install(root, pkg, entry, minimalBackup(t, root));
  assert.equal(r.ok, true, JSON.stringify(r));
  const record = r.record;
  assert.equal(prebuilt.undoPrebuiltMarket(root, record).removed, true);
  assert.equal(fs.existsSync(DIGEST_DIR(root, digest)), false);

  // A record whose dir is not this install's exact market-builds join is refused, never acted on.
  const foreign = { ...record, dir: path.join(marketProgram.linuxRuntimeRoot(root), "market-builds", "9".repeat(64)) };
  assert.equal(prebuilt.undoPrebuiltMarket(root, foreign).ok, false);
  // The record the ruling names, field for field, is what the install actually wrote.
  assert.deepEqual({ ...r.record, stage: undefined }, { digest, dir: DIGEST_DIR(root, digest), created: true, oldBinary: null, oldReceipt: null, stage: undefined });
  assert.match(r.record.stage, new RegExp(`^${DIGEST_DIR(root, digest).replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\.new-[0-9a-f]{8}$`), "the stage path is recorded");
  // An existing build the operator's helper made for other sources is left in place.
  const other = DIGEST_DIR(root, digest);
  fs.mkdirSync(other, { recursive: true });
  fs.writeFileSync(path.join(other, "build.json"), JSON.stringify({ sourceDigest: "2".repeat(64), binarySha256: "3".repeat(64) }));
  fs.writeFileSync(path.join(other, "market-server"), "HELPER-ELF\n");
  assert.equal(prebuilt.undoPrebuiltMarket(root, record).removed, false, "a cache that no longer matches the update is not removed");
  assert.ok(fs.existsSync(other), "the operator's build is untouched");
});

test("G6: a release with no prebuilt for this platform keeps today's rebuild advice and the full class", (t) => {
  const { pkg } = prebuiltPackage(t);
  rewriteManifest(pkg, (m) => { m.market[0].platform = "win32"; });
  const match = prebuilt.matchPrebuiltMarket({ packageRoot: pkg, platform: "linux", arch: process.arch });
  assert.equal(match.ok, false);
  assert.equal(match.damaged, undefined);
  assert.equal(match.code, "PREBUILT_MARKET_ABSENT");
  assert.match(match.reason, new RegExp(`no prebuilt market binary for linux ${process.arch}`));
  const root = F.makeInstall(t);
  syncMarketSources(root, pkg);
  const r = install(root, pkg, null, minimalBackup(t, root));
  assert.equal(r.ok, false);
  assert.equal(r.code, "PREBUILT_MARKET_ABSENT");
  assert.match(r.next, /Rebuild it before starting the market/);
});

test("G7: an installer-managed Integrated LU install is refused like the X-Patch state; nothing is written", (t) => {
  const { pkg } = prebuiltPackage(t);
  const root = F.makeInstall(t);
  syncMarketSources(root, pkg);
  // No direct-deploy receipts, only the installer-managed integrated marker: the helper's classify
  // refuses exactly this state (v1.21-lu-dev: "Installer-managed Integrated Living Universe state
  // is present ... Nothing was changed"), so no mode/profile exists to mirror and the step must
  // refuse instead of inventing the direct pair (fw5 review G, finding 1).
  fs.rmSync(path.join(root, "_local/living-universe-direct-deploy/install.json"));
  fs.rmSync(path.join(root, "_local/living-universe-direct-deploy/managed-install.json"));
  F.writeFile(root, "_local/evejs-linux-integrated-lu/install.json",
    JSON.stringify({ schema: "living-universe-integrated-install/1", evejsVersion: "261108.1" }, null, 2) + "\n");
  const backupPath = minimalBackup(t, root);
  const before = fs.readFileSync(path.join(backupPath, "program.json"));
  const r = install(root, pkg, null, backupPath);
  assert.equal(r.ok, false, JSON.stringify(r));
  assert.equal(r.code, "PREBUILT_MARKET_MODE_UNKNOWN");
  assert.match(r.message, /Integrated Living Universe state is unsupported/);
  assert.match(r.next, /Rebuild it before starting the market/);
  assert.equal(fs.existsSync(path.join(root, NATIVE)), false, "no native binary was placed");
  assert.deepEqual(fs.readFileSync(path.join(backupPath, "program.json")), before, "the backup's program part is untouched");
  assert.equal(fs.existsSync(DIGEST_DIR(root, marketProgram.sourceDigest(pkg))), false, "no cache build was created");
});

test("G8: a cache-conflict refusal or a crash in the window leaves the pre-update binary restorable through the program part", async (t) => {
  const { pkg, entry, digest, binaryRel } = prebuiltPackage(t);
  const newBinary = fs.readFileSync(path.join(pkg, ...binaryRel.split("/")));

  // (a) Deterministic refusal (the reviewer's repro): the launcher's cache holds a broken build of
  // the same digest, so the step refuses AFTER the native switch. The program part must already
  // name the pre-update binary (track-before-write), and the real undo (putBack) restores it.
  {
    const root = F.makeInstall(t);
    withOldNative(root);
    const deps = F.fakeDeps();
    // fw5 join j1: the release `pkg` is now a fast-class update with the real G (its stand-in binary is no
  // executable); this row only needs an update's backup, so it runs a plain files-only release.
  const done = await update.updateInstall(root, F.makePackage(t), { deps, yes: true, now: F.nextNow() });
    assert.equal(done.ok, true, JSON.stringify(done.refusals));
    syncMarketSources(root, pkg);
    const oldBinary = fs.readFileSync(path.join(root, NATIVE));
    const oldReceipt = fs.readFileSync(path.join(root, NATIVE_RECEIPT));
    const cache = DIGEST_DIR(root, digest);
    fs.mkdirSync(cache, { recursive: true });
    fs.writeFileSync(path.join(cache, "build.json"), JSON.stringify({
      schema: "evejs-linux-market-runtime/1", repo: "/other/path", sourceDigest: digest,
      binarySha256: "0".repeat(64) }, null, 2) + "\n");
    fs.writeFileSync(path.join(cache, "market-server"), "HELPER-ELF\n");
    fs.chmodSync(path.join(cache, "market-server"), 0o755);
    const r = install(root, pkg, entry, done.backup.path);
    assert.equal(r.ok, false, JSON.stringify(r));
    assert.equal(r.code, "PREBUILT_MARKET_CACHE_CONFLICT");
    const program = JSON.parse(fs.readFileSync(path.join(done.backup.path, "program.json"), "utf8"));
    assert.ok(program.files.some((f) => f.path === NATIVE),
      "the program part records the pre-update binary before the switch (track-before-write)");
    const undo = await update.undoUpdate(root, { yes: true, deps, now: F.nextNow() });
    assert.equal(undo.ok, true, JSON.stringify(undo.refusals));
    assert.equal(fs.readFileSync(path.join(root, NATIVE)).toString(), oldBinary.toString(),
      "the refused update's putBack restores the pre-update binary byte for byte");
    assert.equal(fs.readFileSync(path.join(root, NATIVE_RECEIPT)).toString(), oldReceipt.toString(),
      "and the pre-update native receipt byte for byte");
  }

  // (b) Crash in the window: the cache creation fails after the native switch (market-builds
  // exists as a file, so the staged dir cannot be made), and the record written before the
  // switch is what makes the same putBack restore work.
  {
    const root = F.makeInstall(t);
    withOldNative(root);
    syncMarketSources(root, pkg);
    const backupPath = minimalBackup(t, root);
    const oldBinary = fs.readFileSync(path.join(root, NATIVE));
    const oldReceipt = fs.readFileSync(path.join(root, NATIVE_RECEIPT));
    const builds = path.join(marketProgram.linuxRuntimeRoot(root), "market-builds");
    fs.mkdirSync(path.dirname(builds), { recursive: true });
    fs.writeFileSync(builds, "not a directory\n");
    const r = install(root, pkg, entry, backupPath);
    assert.equal(r.ok, false, JSON.stringify(r));
    assert.equal(r.code, "PREBUILT_MARKET_INSTALL_FAILED");
    assert.equal(fs.readFileSync(path.join(root, NATIVE)).toString(), newBinary.toString(),
      "the crash is in the window: the switch happened before the cache step failed");
    const program = JSON.parse(fs.readFileSync(path.join(backupPath, "program.json"), "utf8"));
    assert.ok(program.files.some((f) => f.path === NATIVE) && program.files.some((f) => f.path === NATIVE_RECEIPT),
      "the program part records both pre-update files before the switch");
    // putBack's mechanics on the recorded entries: copy the saved program files back.
    for (const rel of [NATIVE, NATIVE_RECEIPT]) {
      fs.copyFileSync(path.join(backupPath, "program", ...rel.split("/")), path.join(root, ...rel.split("/")));
    }
    assert.equal(fs.readFileSync(path.join(root, NATIVE)).toString(), oldBinary.toString(),
      "the pre-update binary is restorable from the program part");
    assert.equal(fs.readFileSync(path.join(root, NATIVE_RECEIPT)).toString(), oldReceipt.toString(),
      "and the pre-update receipt");
  }
});

test("the install keeps an existing valid cache build (the operator's helper owns it) and records created: false", (t) => {
  const { pkg, entry, digest } = prebuiltPackage(t);
  const root = F.makeInstall(t);
  launcherReady(root);
  syncMarketSources(root, pkg);
  assert.equal(install(root, pkg, entry, minimalBackup(t, root)).ok, true);
  const cache = DIGEST_DIR(root, digest);
  const helperMade = fs.statSync(path.join(cache, "market-server"));
  const again = install(root, pkg, entry, minimalBackup(t, root));
  assert.equal(again.ok, true, JSON.stringify(again));
  assert.equal(again.cacheCreated, false, "the second install did not create the cache build");
  assert.deepEqual(fs.statSync(path.join(cache, "market-server")), helperMade, "the existing binary was not rewritten");
  assert.equal(again.record.created, false);
  assert.equal(prebuilt.undoPrebuiltMarket(root, again.record).removed, false, "undo leaves a cache the update did not create");
});

test("the builder step builds, probes and returns its manifest array; make-prebuilt owns the manifest write", async (t) => {
  const release = F.makePackage(t, { marketSource: true });
  const cargoOut = F.tempDir(t, "lu-p5-cargo-out");
  const built = path.join(cargoOut, "release", "market-server");
  fs.mkdirSync(path.dirname(built), { recursive: true });
  fs.writeFileSync(built, "REAL-ELF\n");
  fs.chmodSync(built, 0o755);
  const probes = [];
  const runCargo = async (command, args, options) => {
    assert.equal(command, "cargo");
    assert.deepEqual(args, ["build", "--release", "--locked", "--manifest-path", path.join(release, MS, "Cargo.toml")]);
    assert.equal(options.env.CARGO_TARGET_DIR, cargoOut);
    assert.equal(options.env.CARGO_HOME, "/srv/drive1/lu/cargo-home");
    return { code: 0, output: "ok" };
  };
  const r = await prebuilt.buildPrebuiltMarket({ releaseRoot: release, targetDir: cargoOut,
    cargoHome: "/srv/drive1/lu/cargo-home",
    runCargo, runBinary: (binary) => { probes.push(binary); return capable(); } });
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.equal(probes.length, 1, "the built binary was probed exactly once before packaging");
  assert.equal(probes[0], built);
  const outBinary = path.join(release, "prebuilt", "market", `linux-${process.arch}`, "market-server");
  assert.equal(fs.readFileSync(outBinary).toString(), "REAL-ELF\n");
  assert.equal(fs.statSync(outBinary).mode & 0o777, 0o755);
  assert.equal(fs.existsSync(path.join(release, "prebuilt", "manifest.json")), false, "the step does not write the manifest");
  assert.deepEqual(r.market, [{ platform: "linux", arch: process.arch,
    sourceDigest: r.sourceDigest, binary: `prebuilt/market/linux-${process.arch}/market-server`, sha256: F.sha(outBinary) }]);

  // The CLI's own atomic writer merges both pieces' arrays and refuses to mix releases.
  const cli = require(path.join(repoRoot, "tools", "lu-update", "make-prebuilt.js"));
  const nodeModules = [{ dir: "", platform: "linux", arch: process.arch, nodeAbi: 1, lockSha256: "0".repeat(64), files: [] }];
  const manifest = cli.writeManifest({ outRoot: release, release: "261114.1", commit: "b".repeat(40),
    nodeModules, market: r.market });
  assert.equal(manifest.schema, "lu-prebuilt.v1");
  assert.deepEqual(manifest.market, r.market);
  assert.deepEqual(manifest.nodeModules, nodeModules);
  const again = cli.writeManifest({ outRoot: release, release: "261114.1", nodeModules: [], market: [] });
  assert.equal(again.market.length, 1, "an empty re-run keeps the recorded entry");
  assert.throws(() => cli.writeManifest({ outRoot: release, release: "261115.1", nodeModules: [], market: [] }),
    /refusing to mix releases/);
  assert.throws(() => cli.writeManifest({ outRoot: F.tempDir(t, "lu-p5-manifest-new"), nodeModules: [], market: [] }),
    /needs the release's name and commit/);
});

test("the builder refuses a failed cargo build and writes no prebuilt", async (t) => {
  const release = F.makePackage(t, { marketSource: true });
  const r = await prebuilt.buildPrebuiltMarket({ releaseRoot: release,
    targetDir: F.tempDir(t, "lu-p5-cargo-bad"),
    runCargo: async () => ({ code: 101, output: "error: could not compile" }) });
  assert.equal(r.ok, false);
  assert.equal(r.code, "LU_MARKET_BUILD_FAILED");
  assert.match(r.output, /could not compile/);
  assert.equal(fs.existsSync(path.join(release, "prebuilt")), false, "no prebuilt folder was written");
});

test("the install reports its own step time and stays well inside the 15 s budget on a 10 MB binary", (t) => {
  const { pkg, entry } = prebuiltPackage(t, { binary: "P".repeat(10 * 1024 * 1024) });
  const root = F.makeInstall(t);
  syncMarketSources(root, pkg);
  const steps = [];
  const r = install(root, pkg, entry, minimalBackup(t, root), { onStep: (step, info) => steps.push({ step, info }) });
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.deepEqual(steps.map((s) => s.step), ["market-binary"]);
  assert.equal(typeof steps[0].info.ms, "number");
  assert.ok(r.ms >= 0 && r.ms < 15000, `install of a 10 MB binary took ${r.ms} ms`);
});

// ---------------------------------------------------------------------------------------------
// r3 rows (Opus FINAL 626feabd), each RED on the r2 code first.

test("R3-1: undo deletes exactly the recorded stage, never a sibling by prefix; a crash-left stage goes when the digest dir is absent", (t) => {
  const { pkg, entry, digest } = prebuiltPackage(t);
  const root = F.makeInstall(t);
  launcherReady(root);
  syncMarketSources(root, pkg);
  const r = install(root, pkg, entry, minimalBackup(t, root));
  assert.equal(r.ok, true, JSON.stringify(r));
  const dir = DIGEST_DIR(root, digest);
  assert.equal(typeof r.record.stage, "string", "the record names the exact stage path");
  // A sibling the update never recorded survives the undo.
  const foreign = `${dir}.new-deadbeef`;
  fs.mkdirSync(foreign);
  assert.equal(prebuilt.undoPrebuiltMarket(root, r.record).removed, true);
  assert.equal(fs.existsSync(dir), false);
  assert.equal(fs.existsSync(foreign), true, "a <digest>.new-* sibling that is not the recorded stage is not touched");
  // Crash between staging and rename: the digest dir is absent, the recorded stage is left over.
  fs.mkdirSync(r.record.stage);
  fs.writeFileSync(path.join(r.record.stage, "market-server"), "half\n");
  const undo = prebuilt.undoPrebuiltMarket(root, r.record);
  assert.equal(undo.ok, true, JSON.stringify(undo));
  assert.equal(fs.existsSync(r.record.stage), false, "the crash-left stage is removed");
  assert.equal(fs.existsSync(foreign), true, "still only the recorded stage");
  // A record whose stage is not exactly <digest dir>.new-<8 hex> is refused, never acted on.
  assert.equal(prebuilt.undoPrebuiltMarket(root, { ...r.record, stage: foreign.replace("deadbeef", "dead/../x") }).ok, false);
  assert.equal(prebuilt.undoPrebuiltMarket(root, { ...r.record, stage: path.join(root, "config") }).ok, false);
  assert.equal(fs.existsSync(path.join(root, "config")), true);
});

test("R3-2: an install with no market-builds folder creates no launcher folders; status and tree after undo == before", async (t) => {
  const { pkg, entry } = prebuiltPackage(t);
  const root = F.makeInstall(t);
  syncMarketSources(root, pkg);
  const runtime = marketProgram.linuxRuntimeRoot(root);
  const parent = path.dirname(runtime);
  const listParent = () => (fs.existsSync(parent) ? fs.readdirSync(parent).sort() : null);
  const before = listParent();
  const lines = [];
  const r = install(root, pkg, entry, minimalBackup(t, root), { log: (line) => lines.push(line) });
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.equal(fs.existsSync(path.join(runtime, "market-builds")), false, "no market-builds folder was created");
  assert.deepEqual(listParent(), before, "no launcher folder appeared next to the install");
  assert.equal(r.record.created, false);
  assert.equal(r.cacheCreated, false);
  assert.ok(lines.some((line) => /compat(ibility)? cache.*skipped|skipped.*compat(ibility)? cache/i.test(line)), lines.join("\n"));
  const statusAfter = marketProgram.marketProgramStatus(root, { platform: "linux" });
  assert.equal(statusAfter.state, "current", statusAfter.lines.join(" "));
  const undo = prebuilt.undoPrebuiltMarket(root, r.record);
  assert.equal(undo.ok, true, JSON.stringify(undo));
  assert.deepEqual(listParent(), before, "undo leaves no new empty parents");
  assert.equal(marketProgram.marketProgramStatus(root, { platform: "linux" }).how, statusAfter.how, "the undo of the cache step does not flip the status branch");
  assert.equal(statusAfter.how, "target-release", "no launcher branch was introduced");
});

test("R3-3: a pre-existing valid cache is kept only after the probe passes (one probe of the cache binary)", (t) => {
  const { pkg, entry, digest } = prebuiltPackage(t);
  const root = F.makeInstall(t);
  launcherReady(root);
  syncMarketSources(root, pkg);
  assert.equal(install(root, pkg, entry, minimalBackup(t, root)).ok, true);
  const cacheBinary = path.join(DIGEST_DIR(root, digest), "market-server");
  const probed = [];
  const again = install(root, pkg, entry, minimalBackup(t, root), { runBinary: (bin) => { probed.push(bin); return capable(); } });
  assert.equal(again.ok, true, JSON.stringify(again));
  assert.equal(probed.filter((b) => b === cacheBinary).length, 1, `the cache binary is probed exactly once (${probed.join(", ")})`);
  const bad = install(root, pkg, entry, minimalBackup(t, root), { runBinary: (bin) => (bin === cacheBinary ? unfenced() : capable()) });
  assert.equal(bad.ok, false, "a cache whose binary does not fence writers is not kept");
  assert.equal(bad.code, "PREBUILT_MARKET_CACHE_CONFLICT");
});

test("R3-4: matchPrebuiltMarket refuses a non-linux platform even when the manifest carries an entry for it", (t) => {
  const { pkg } = prebuiltPackage(t);
  rewriteManifest(pkg, (m) => { m.market[0].platform = "win32"; });
  const match = prebuilt.matchPrebuiltMarket({ packageRoot: pkg, platform: "win32", arch: process.arch });
  assert.equal(match.ok, false, "the platform gate holds before the manifest is read");
  assert.equal(match.code, "PREBUILT_MARKET_ABSENT");
  assert.match(match.reason, /prebuilt install is built for Linux/);
});

test("R3-5: the builder re-checks the market source digest after cargo", async (t) => {
  const release = F.makePackage(t, { marketSource: true });
  const cargoOut = F.tempDir(t, "lu-p5-cargo-moved");
  const built = path.join(cargoOut, "release", "market-server");
  fs.mkdirSync(path.dirname(built), { recursive: true });
  fs.writeFileSync(built, "REAL-ELF\n");
  fs.chmodSync(built, 0o755);
  const r = await prebuilt.buildPrebuiltMarket({ releaseRoot: release, targetDir: cargoOut, runBinary: capable,
    runCargo: async () => {
      F.writeFile(release, "externalservices/market-server/src/main.rs", "fn main() { println!(\"changed during the build\"); }\n");
      return { code: 0, output: "ok" };
    } });
  assert.equal(r.ok, false, JSON.stringify(r));
  assert.equal(r.code, "PREBUILT_MARKET_BUILD_SOURCES_CHANGED");
  assert.equal(fs.existsSync(path.join(release, "prebuilt")), false, "nothing was packaged");
});

// R3-6 (make-prebuilt tolerated an absent piece F module) is retired with the stand-in: F is merged,
// make-prebuilt requires it, and luFastUpdateJoin.test.js J5/J5b/J5c cover the dispatcher's source rules.
