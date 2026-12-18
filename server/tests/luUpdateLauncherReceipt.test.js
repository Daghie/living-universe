"use strict";

// Update framework P8 (owner order 15 Dec 2026, coord decision B2 + B4): the LU launcher's install
// receipt `.evejs-lu-prototype-install.json` (schema evejs-lu-prototype-install.v1, written by
// V0nCleef/evejs-launcher-lu src/core/lu_installation.py) makes a folder an update TARGET, and
// update / undo-update / failed-update keep it consistent with the files in the folder.
// The launcher's `load_download` refuses a folder whose receipt `commit` is not 40 hex or whose
// `setup_sha256` differs from the sha256 of tools/Setup/Setup-EvEJS.ps1; this suite checks the same.
// The fixtures are tiny folders in temp dirs; no world is opened outside the fakes of the P5 suite.

const test = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");

const F = require("./helpers/luUpdateP5Fakes");
const { abs, writeFile, readText, makeInstall, makePackage, fakeDeps, nextNow, tempDir } = F;

const repoRoot = path.join(__dirname, "..", "..");
const update = require(path.join(repoRoot, "tools", "lu-update", "update.js"));
const linuxConf = require(path.join(repoRoot, "tools", "lu-update", "linuxConf.js"));
const realInventory = require(path.join(repoRoot, "tools", "lu-update", "inventory.js"));

const RECEIPT = ".evejs-lu-prototype-install.json";
const SETUP = "tools/Setup/Setup-EvEJS.ps1";
const sha256 = (text) => crypto.createHash("sha256").update(text).digest("hex");

// The launcher's own check (load_download), restated.
function launcherAccepts(root) {
  const data = JSON.parse(readText(root, RECEIPT));
  assert.equal(data.schema, "evejs-lu-prototype-install.v1");
  assert.match(data.commit, /^[0-9a-f]{40}$/);
  assert.equal(data.setup_sha256, sha256(fs.readFileSync(abs(root, SETUP))), "the receipt's setup_sha256 matches the setup script");
  return data;
}

function receiptFor(root, setupText, extra = {}) {
  return JSON.stringify({
    target: root, commit: "a".repeat(40), archive_sha256: "c".repeat(64), setup_sha256: sha256(setupText),
    repository: "Daghie/living-universe-legacy", branch: "dev", schema: "evejs-lu-prototype-install.v1",
    source: "package", package_name: "lu-dev.zip", package_sha256_verified: true, ...extra,
  }, null, 2) + "\n";
}

// An install made by the launcher: the F.makeInstall tree without the LU installer's receipts, plus
// the launcher's receipt and its setup script (a released file, so the update replaces it).
function launcherInstall(t, receiptExtra) {
  const root = makeInstall(t, {
    shape: "none",
    release: { extraFiles: { "server/src/dropped.js": "old\n", "server/src/unchanged.js": "same\n", [SETUP]: "old setup\n" } },
  });
  writeFile(root, RECEIPT, receiptFor(root, "old setup\n", receiptExtra));
  return root;
}

function launcherPackage(t, extra = {}) {
  return makePackage(t, { extraFiles: { [SETUP]: "new setup\n" }, ...extra });
}

// Real shape detection (pure file reads) instead of the P5 fake, which only knows direct-deploy.
function depsWithRealShape() {
  const deps = fakeDeps();
  deps.inventory = { ...deps.inventory, detectInstallShape: realInventory.detectInstallShape };
  return deps;
}

function run(root, pkg, deps, extra = {}) {
  return update.updateInstall(root, pkg, { yes: true, deps, now: nextNow(), ...extra });
}

// ---------------------------------------------------------------------------------------------
// B2: the receipt makes a folder an update target

function targetFolder(t, name, receipt) {
  const root = path.join(tempDir(t, "lu-launcher-target-"), name);
  writeFile(root, "config/version.json", JSON.stringify({ evejsVersion: "261130.2", configSchemaVersion: 3 }));
  // The launcher accepts a receipt only when its target is this folder (S1); "/x" stands for it.
  if (receipt !== undefined) writeFile(root, RECEIPT, receipt.replace(`"target": "/x"`, `"target": ${JSON.stringify(root)}`));
  return root;
}

test("B2: a folder with only the launcher receipt (any name) is accepted as the update target", (t) => {
  const root = targetFolder(t, "My LU world", receiptFor("/x", "s"));
  const got = linuxConf.resolveTarget({ folder: root, expectedEvejsVersion: "261130.2" });
  assert.equal(got.kind, "lu-install");
  assert.equal(got.folder, fs.realpathSync.native(root));
});

test("B2 bite: no receipt, or a receipt that is not the launcher's, is still refused as TARGET_KIND", (t) => {
  const none = targetFolder(t, "My LU world");
  assert.throws(() => linuxConf.resolveTarget({ folder: none, expectedEvejsVersion: "261130.2" }), (e) => e.code === "TARGET_KIND");
  for (const [label, text] of [
    ["wrong schema", receiptFor("/x", "s", { schema: "something-else.v1" })],
    ["commit not 40 hex", receiptFor("/x", "s", { commit: "abc" })],
    ["not JSON", "not json"],
    ["a list", "[]"],
  ]) {
    const root = targetFolder(t, `Bad ${label}`, text);
    assert.throws(() => linuxConf.resolveTarget({ folder: root, expectedEvejsVersion: "261130.2" }), (e) => e.code === "TARGET_KIND", label);
  }
});

test("B2: the install shape of a launcher folder is launcher-package (full-tree), a Git checkout is still refused", (t) => {
  const root = targetFolder(t, "L", receiptFor("/x", "s"));
  const shape = realInventory.detectInstallShape(root);
  assert.equal(shape.shape, "launcher-package");
  assert.equal(shape.adapter, "full-tree");
  assert.equal(shape.updateAllowed, true);
  fs.mkdirSync(path.join(root, ".git"));
  const git = realInventory.detectInstallShape(root);
  assert.equal(git.shape, "git-checkout");
  assert.equal(git.updateAllowed, false);
  const bad = targetFolder(t, "B", receiptFor("/x", "s", { schema: "nope" }));
  assert.equal(realInventory.detectInstallShape(bad).updateAllowed, false, "an invalid receipt gives no shape");
});

// ---------------------------------------------------------------------------------------------
// B4: the receipt follows the files

test("B4: update on a launcher-only install succeeds and rewrites commit and setup_sha256, nothing else", async (t) => {
  const root = launcherInstall(t);
  const before = JSON.parse(readText(root, RECEIPT));
  const result = await run(root, launcherPackage(t), depsWithRealShape());
  assert.equal(result.ok, true, JSON.stringify(result.refusals));
  assert.equal(readText(root, SETUP), "new setup\n", "the setup script is the release's");
  const after = launcherAccepts(root);
  assert.equal(after.commit, "b".repeat(40), "commit is the release's");
  for (const key of Object.keys(before)) {
    if (key === "commit" || key === "setup_sha256") continue;
    assert.deepEqual(after[key], before[key], `${key} is kept`);
  }
  assert.deepEqual(Object.keys(after).slice(0, Object.keys(before).length), Object.keys(before), "key order is kept");
  assert.ok(readText(root, RECEIPT).endsWith("}\n"), "written like the launcher writes it: indent 2, final newline");
  assert.equal(after.lu_update.previousCommit, "a".repeat(40));
  assert.equal(after.lu_update.release, "261114.1");
});

test("B4: undo-update puts the launcher receipt back byte for byte", async (t) => {
  const root = launcherInstall(t);
  const bytes = fs.readFileSync(abs(root, RECEIPT));
  const deps = depsWithRealShape();
  assert.equal((await run(root, launcherPackage(t), deps)).ok, true);
  assert.notDeepEqual(fs.readFileSync(abs(root, RECEIPT)), bytes, "the update changed it");
  const undo = await update.undoUpdate(root, { yes: true, deps, now: nextNow() });
  assert.equal(undo.ok, true, JSON.stringify(undo.refusals));
  assert.deepEqual(fs.readFileSync(abs(root, RECEIPT)), bytes);
  assert.equal(readText(root, SETUP), "old setup\n");
});

test("B4: a failure after the receipt was written puts it back byte for byte", async (t) => {
  const root = launcherInstall(t);
  const bytes = fs.readFileSync(abs(root, RECEIPT));
  const result = await run(root, launcherPackage(t), depsWithRealShape(), {
    onStep: (step) => { if (step === "verify") throw new Error("injected failure at verify"); },
  });
  assert.equal(result.ok, false);
  assert.deepEqual(fs.readFileSync(abs(root, RECEIPT)), bytes);
  assert.equal(readText(root, SETUP), "old setup\n");
});

test("B4: a release stamp without a 40-hex commit is refused before anything changes (the receipt could not name it)", async (t) => {
  const root = launcherInstall(t);
  const bytes = fs.readFileSync(abs(root, RECEIPT));
  const pkg = launcherPackage(t);
  const stampFile = abs(pkg, "config/lu-version.json");
  const stamp = JSON.parse(fs.readFileSync(stampFile, "utf8"));
  fs.writeFileSync(stampFile, JSON.stringify({ ...stamp, commit: "not-a-sha" }));
  const result = await run(root, pkg, depsWithRealShape());
  assert.equal(result.ok, false);
  assert.deepEqual(fs.readFileSync(abs(root, RECEIPT)), bytes);
  assert.equal(readText(root, SETUP), "old setup\n", "nothing was written");
});

test("B4: an install that has the LU installer's receipts AND the launcher receipt gets both rewritten", async (t) => {
  const root = makeInstall(t, {
    release: { extraFiles: { "server/src/dropped.js": "old\n", "server/src/unchanged.js": "same\n", [SETUP]: "old setup\n" } },
  });
  writeFile(root, RECEIPT, receiptFor(root, "old setup\n"));
  const result = await run(root, launcherPackage(t), fakeDeps());
  assert.equal(result.ok, true, JSON.stringify(result.refusals));
  assert.equal(launcherAccepts(root).commit, "b".repeat(40));
  assert.equal(JSON.parse(readText(root, "_local/living-universe-direct-deploy/managed-install.json")).sourceCommit, "b".repeat(40));
});

test("B4: a receipt of a different shape (an install without the launcher receipt) is never created", async (t) => {
  const root = makeInstall(t);
  const result = await run(root, makePackage(t), fakeDeps());
  assert.equal(result.ok, true, JSON.stringify(result.refusals));
  assert.equal(fs.existsSync(abs(root, RECEIPT)), false);
});

// S1 (FINAL review): the receipt test is the launcher's own (lu_installation.py read_download_receipt):
// official repository, dev branch, a known source, and a target that is THIS folder.
test("S1 a fork, another branch, a copied folder or a bad source is not a launcher receipt", (t) => {
  const receipts = require(path.join(repoRoot, "tools", "lu-update", "launcherReceipt.js"));
  const good = launcherInstall(t);
  assert.notEqual(receipts.readReceipt(good), null, "control: the official receipt is accepted");
  assert.equal(receipts.hasLauncherReceipt(good), true);
  const bad = {
    fork: { repository: "someone/living-universe-legacy" },
    otherBranch: { branch: "main" },
    badSource: { source: "usb-stick" },
    badPackageName: { package_name: 7 },
    badVerified: { package_sha256_verified: "yes" },
    copiedFolder: { target: "/somewhere/else/original-install" },
  };
  for (const [name, extra] of Object.entries(bad)) {
    const root = launcherInstall(t, extra);
    assert.equal(receipts.readReceipt(root), null, `${name} is refused`);
    assert.equal(receipts.hasLauncherReceipt(root), false, `${name} is not an update target`);
  }
});

// Public launcher (owner order 18 Dec 2026): the public repo's main branch is an official source too,
// but only as an exact (repository, branch) pair.
test("S2 the public pair (living-universe, main) and the legacy pair (living-universe-legacy, dev) are accepted", (t) => {
  const receipts = require(path.join(repoRoot, "tools", "lu-update", "launcherReceipt.js"));
  const pub = launcherInstall(t, { repository: "Daghie/living-universe", branch: "main" });
  assert.notEqual(receipts.readReceipt(pub), null, "public pair accepted");
  assert.equal(receipts.hasLauncherReceipt(pub), true);
  assert.notEqual(receipts.readReceipt(launcherInstall(t)), null, "legacy pair still accepted");
});

test("S2 forks, other repos, wrong branches and mixed pairs are refused", (t) => {
  const receipts = require(path.join(repoRoot, "tools", "lu-update", "launcherReceipt.js"));
  const bad = {
    pubFork: { repository: "someone/living-universe", branch: "main" },
    pubWrongBranch: { repository: "Daghie/living-universe", branch: "dev" },
    pubOtherBranch: { repository: "Daghie/living-universe", branch: "feature" },
    privWrongBranch: { repository: "Daghie/living-universe-legacy", branch: "main" },
    otherRepo: { repository: "Daghie/other", branch: "main" },
    caseVariant: { repository: "daghie/living-universe", branch: "main" },
    suffix: { repository: "Daghie/living-universe-x", branch: "main" },
    emptyPair: { repository: "", branch: "" },
  };
  for (const [name, extra] of Object.entries(bad)) {
    const root = launcherInstall(t, extra);
    assert.equal(receipts.readReceipt(root), null, `${name} is refused`);
    assert.equal(receipts.hasLauncherReceipt(root), false, `${name} is not an update target`);
  }
});
