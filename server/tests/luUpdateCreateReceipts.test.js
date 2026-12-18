"use strict";

// Port to 261126.2 (R23 finding L1): a NEW folder (stock install + LU overlay) has no direct-deploy
// receipts, and the Linux launcher's compat check accepts Living Universe only with both, naming
// that folder and one exact commit. createDirectDeployReceipts writes them, fail-closed.

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const F = require("./helpers/luUpdateP5Fakes");
const { abs, readText, writeFile, makeInstall, launcherCheck, tempDir } = F;

const repoRoot = path.join(__dirname, "..", "..");
const fullTree = require(path.join(repoRoot, "tools", "lu-update", "fullTree.js"));
const updateCli = require(path.join(repoRoot, "tools", "lu-update", "updateCli.js"));

const DIR = "_local/living-universe-direct-deploy";
const COMMIT = "b".repeat(40);

// A fresh folder: an LU install whose receipts were (rightly) not carried over.
function freshFolder(t) {
  const root = makeInstall(t, { evejs: "261126.2" });
  fs.rmSync(abs(root, DIR), { recursive: true, force: true });
  return root;
}

// The unpacked release the folder is made from: the same program files, without the folder's own _local.
function releaseOf(t, root) {
  const pkg = path.join(tempDir(t, "lu-release-"), "release");
  fs.cpSync(root, pkg, { recursive: true, filter: (src) => !/[\\/]_local([\\/]|$)/.test(src) });
  return pkg;
}

const read = (root, name) => JSON.parse(readText(root, `${DIR}/${name}`));

// What the launcher's compat helper checks on top of the file check (lu-compat classify_direct_lu,
// as R23 read it): both receipts, their schemas, one exact commit, and the folder it runs from.
function launcherReceiptCheck(root) {
  let deployment;
  let managed;
  try {
    deployment = read(root, "install.json");
    managed = read(root, "managed-install.json");
  } catch {
    return "Direct Living Universe state is incomplete.";
  }
  if (deployment.schema !== "living-universe-direct-deployment/2") return "Unsupported deployment receipt schema.";
  if (managed.schema !== "living-universe-direct-managed-install/2") return "Unsupported managed-install receipt schema.";
  if (path.resolve(deployment.playableRoot) !== path.resolve(root)) return "The receipt belongs to a different EveJS path.";
  if (!/^[0-9a-f]{40}$/.test(deployment.source.candidateCommit) || deployment.source.candidateCommit !== managed.sourceCommit) return "The receipts name different commits.";
  if (managed.fileCount !== managed.files.length) return "The managed file count is wrong.";
  return launcherCheck(root);
}

test("a fresh folder without receipts gets both, and the launcher check passes", (t) => {
  const root = freshFolder(t);
  assert.notEqual(launcherReceiptCheck(root), null, "without receipts the launcher blocks");
  const made = fullTree.createDirectDeployReceipts({ installRoot: root, packageRoot: releaseOf(t, root), commit: COMMIT, evejsVersion: "261126.2" });
  assert.equal(made.created, true);
  assert.equal(launcherReceiptCheck(root), null);
  const deployment = read(root, "install.json");
  const managed = read(root, "managed-install.json");
  assert.equal(deployment.playableRoot, root);
  assert.equal(deployment.source.candidateCommit, COMMIT);
  assert.equal(deployment.source.baselineTag, "stock-261126.2");
  assert.equal(managed.sourceCommit, COMMIT);
  assert.equal(managed.fileCount, made.files);
  assert.ok(managed.files.some((f) => f.kind === "managed" && /^[0-9A-F]{64}$/.test(f.sha256) && f.size >= 0));
  assert.ok(managed.files.some((f) => f.kind === "seeded-operator-config" && f.sha256 === undefined), "settings are presence-only");
  assert.ok(!managed.files.some((f) => f.path.startsWith("_local/")), "no operator data in the receipt");
});

test("the check bites: an edited managed file, or a receipt naming another folder, is refused", (t) => {
  const root = freshFolder(t);
  fullTree.createDirectDeployReceipts({ installRoot: root, packageRoot: releaseOf(t, root), commit: COMMIT, evejsVersion: "261126.2" });
  const managed = read(root, "managed-install.json");
  const target = managed.files.find((f) => f.kind === "managed");
  const original = fs.readFileSync(abs(root, target.path));
  fs.appendFileSync(abs(root, target.path), "\n// edited\n");
  assert.match(launcherReceiptCheck(root), /managed file changed/);
  fs.writeFileSync(abs(root, target.path), original);
  assert.equal(launcherReceiptCheck(root), null);
  const deployment = read(root, "install.json");
  writeFile(root, `${DIR}/install.json`, JSON.stringify({ ...deployment, playableRoot: "/somewhere/else/EveJS LU" }));
  assert.match(launcherReceiptCheck(root), /different EveJS path/);
});

test("receipts copied from another folder are never adopted or overwritten", (t) => {
  const root = makeInstall(t, { evejs: "261126.2" });
  const old = read(root, "install.json");
  writeFile(root, `${DIR}/install.json`, JSON.stringify({ ...old, playableRoot: "/old/folder" }));
  const before = [readText(root, `${DIR}/install.json`), readText(root, `${DIR}/managed-install.json`)];
  assert.throws(() => fullTree.createDirectDeployReceipts({ installRoot: root, packageRoot: releaseOf(t, root), commit: COMMIT, evejsVersion: "261126.2" }), { code: "RECEIPTS_PRESENT" });
  assert.deepEqual([readText(root, `${DIR}/install.json`), readText(root, `${DIR}/managed-install.json`)], before);
  assert.match(launcherReceiptCheck(root), /different EveJS path/, "and the launcher still refuses the copied pair");
  // one receipt alone also blocks (an incomplete pair is not completed silently)
  fs.rmSync(abs(root, `${DIR}/managed-install.json`));
  assert.throws(() => fullTree.createDirectDeployReceipts({ installRoot: root, packageRoot: releaseOf(t, root), commit: COMMIT, evejsVersion: "261126.2" }), { code: "RECEIPTS_PRESENT" });
});

test("a folder holding another EveJS version is not sealed with the expected one", (t) => {
  const root = freshFolder(t); // makeInstall evejs 261126.2
  assert.throws(() => fullTree.createDirectDeployReceipts({ installRoot: root, packageRoot: releaseOf(t, root), commit: COMMIT, evejsVersion: "261130.2" }),
    { code: "RECEIPT_VERSION" });
  assert.equal(fs.existsSync(abs(root, DIR)), false, "nothing written");
});

test("bad inputs write nothing", (t) => {
  const root = freshFolder(t);
  const ok = { installRoot: root, packageRoot: releaseOf(t, root), commit: COMMIT, evejsVersion: "261126.2" };
  const cases = [
    ["relative root", { ...ok, installRoot: "relative/folder" }, "RECEIPT_ROOT"],
    ["missing root", { ...ok, installRoot: path.join(root, "nope") }, "RECEIPT_ROOT"],
    ["no release named", { ...ok, packageRoot: undefined }, "RECEIPT_PACKAGE"],
    ["relative release", { ...ok, packageRoot: "rel/release" }, "RECEIPT_PACKAGE"],
    ["short commit", { ...ok, commit: "abc123" }, "RECEIPT_COMMIT"],
    ["upper-case commit", { ...ok, commit: "B".repeat(40) }, "RECEIPT_COMMIT"],
    ["no version", { ...ok, evejsVersion: "" }, "RECEIPT_VERSION"],
    ["missing listed file", { ...ok, files: ["server/src/not-there.js"] }, "RECEIPT_FILES"],
    ["file outside the folder", { ...ok, files: ["../outside.js"] }, "RECEIPT_FILES"],
    ["empty list", { ...ok, files: [] }, "RECEIPT_FILES"],
  ];
  for (const [name, input, code] of cases) {
    assert.throws(() => fullTree.createDirectDeployReceipts(input), { code }, name);
    assert.equal(fs.existsSync(abs(root, DIR)), false, `${name}: nothing written`);
  }
});

test("create-receipts on the command line: exit 0 and a passing check; a bad commit exits 2 and writes nothing", async (t) => {
  const root = freshFolder(t);
  const lines = { out: [], err: [] };
  const io = { out: (l) => lines.out.push(l), err: (l) => lines.err.push(l) };
  assert.equal(await updateCli.run(["create-receipts", "--install", root, "--package", releaseOf(t, root), "--commit", "nothex", "--evejs-version", "261126.2"], { io }), 2);
  assert.equal(fs.existsSync(abs(root, DIR)), false);
  assert.equal(await updateCli.run(["create-receipts", "--install", root, "--package", releaseOf(t, root), "--commit", COMMIT, "--evejs-version", "261126.2"], { io }), 0);
  assert.equal(launcherReceiptCheck(root), null);
  assert.ok(lines.out.some((l) => /Launcher receipts created/.test(l)));
});

test("a folder that differs from its release is never sealed (cut-off or edited overlay)", (t) => {
  const root = freshFolder(t);
  const release = releaseOf(t, root);
  const input = { installRoot: root, packageRoot: release, commit: COMMIT, evejsVersion: "261126.2" };
  assert.equal(fullTree.createDirectDeployReceipts({ ...input, now: new Date(0) }).created, true, "equal folder: sealed");
  fs.rmSync(abs(root, DIR), { recursive: true });
  const managed = fullTree.programFileList(release, fullTree.loadPolicy(release)).files.find((rel) => rel.startsWith("server/src/") && rel.endsWith(".js"));
  assert.ok(managed, "a managed file to damage");
  const original = fs.readFileSync(abs(root, managed));
  fs.appendFileSync(abs(root, managed), "\n// an edit the release does not have\n");
  assert.throws(() => fullTree.createDirectDeployReceipts(input), (e) => e.code === "RECEIPT_MISMATCH" && e.message.includes(managed));
  assert.equal(fs.existsSync(abs(root, DIR)), false, "nothing written");
  fs.writeFileSync(abs(root, managed), original);
  fs.rmSync(abs(root, managed));
  assert.throws(() => fullTree.createDirectDeployReceipts(input), { code: "RECEIPT_FILES" }, "a file the overlay never laid down");
  assert.equal(fs.existsSync(abs(root, DIR)), false);
});

test("a folder inside a protected folder is refused", (t) => {
  const root = freshFolder(t);
  const input = { installRoot: root, packageRoot: releaseOf(t, root), commit: COMMIT, evejsVersion: "261126.2" };
  assert.throws(() => fullTree.createDirectDeployReceipts({ ...input, refuseInside: [path.dirname(root)] }), { code: "RECEIPT_PROTECTED" });
  assert.equal(fs.existsSync(abs(root, DIR)), false);
  assert.ok(require(path.join(repoRoot, "tools", "lu-update", "linuxConf.js")).PROTECTED_FOLDERS.includes("/srv/evejs-update-test"));
});
