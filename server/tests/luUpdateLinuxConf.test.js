"use strict";

// Port to 261126.2 install step: the copied .evejs-linux.conf must name the NEW folder (line 1
// EVEJS_REPO=), changing nothing else, and never inside the folder the owner plays from.

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { spawnSync } = require("node:child_process");

const { tempDir } = require("./helpers/luUpdateP5Fakes");
const repoRoot = path.join(__dirname, "..", "..");
const linuxConf = require(path.join(repoRoot, "tools", "lu-update", "linuxConf.js"));
const updateCli = require(path.join(repoRoot, "tools", "lu-update", "updateCli.js"));

const REST = [
  "EVEJS_VERSION=261126.2", "SUPPORTED_BUILD=3724492",
  "EVE_CLIENT_SELECTED=/srv/drive3/EVE\\ Online\\ -\\ 3724492",
  "NODE_BIN=/home/USER/.local/share/evejs-linux/node26/bin/node", "MARKET_LABEL=v1\\ —\\ Synthetic\\ Jita", "",
].join("\n");
const confText = (repo) => `EVEJS_REPO=${repo}\n${REST}`;

function folder(t, name = "New Folder (LU) 261126.2") {
  const root = path.join(tempDir(t, "lu-conf-"), name);
  fs.mkdirSync(root, { recursive: true });
  fs.writeFileSync(path.join(root, ".evejs-linux.conf"), confText("/srv/evejs-update-test"), { mode: 0o600 });
  fs.chmodSync(path.join(root, ".evejs-linux.conf"), 0o600);
  return root;
}
const conf = (root) => path.join(root, ".evejs-linux.conf");
const NO_PROTECTED = { refuseInside: [] };

// A folder under a temp "owner drive": config/version.json always, the LU stamp marks a folder
// the tool wrote (the last-updated LU folder), and a named folder without it is the new folder.
function ownerFolder(t, ownerParent, name, { evejs, stamp = false, withConf = false } = {}) {
  const root = path.join(ownerParent, name);
  fs.mkdirSync(path.join(root, "config"), { recursive: true });
  fs.writeFileSync(path.join(root, "config", "version.json"), JSON.stringify({ evejsVersion: evejs, configSchemaVersion: 3 }), { mode: 0o600 });
  if (stamp) {
    fs.writeFileSync(path.join(root, "config", "lu-version.json"),
      JSON.stringify({ format: 1, luRelease: "261201.1", bundle: 31, commit: "a".repeat(40), evejsVersion: evejs, worldDataLevel: 2 }), { mode: 0o600 });
  }
  if (withConf) fs.writeFileSync(conf(root), confText("/srv/evejs-update-test"), { mode: 0o600 });
  return root;
}

// Every file under a folder with its bytes: two identical snapshots mean nothing was written.
function snapshot(root) {
  const files = [];
  const walk = (dir) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else files.push([path.relative(root, full), fs.readFileSync(full, "utf8")]);
    }
  };
  walk(root);
  return files.sort((a, b) => a[0].localeCompare(b[0]));
}

test("EVEJS_REPO is rewritten to the new folder; every other byte and the 600 mode stay", (t) => {
  const root = folder(t);
  const result = linuxConf.rewriteLinuxConfRepo({ installRoot: root, ...NO_PROTECTED });
  assert.equal(result.changed, true);
  const after = fs.readFileSync(conf(root), "utf8");
  assert.equal(after, confText(linuxConf.shellQuote(fs.realpathSync.native(root))));
  assert.equal(after.split("\n").slice(1).join("\n"), REST, "lines 2.. byte-identical");
  assert.equal(fs.statSync(conf(root)).mode & 0o777, 0o600);
  // the launcher sources the file: bash must read the same path back
  const read = spawnSync("bash", ["-c", `source "$1"; printf %s "$EVEJS_REPO"`, "x", conf(root)], { encoding: "utf8" });
  assert.equal(read.stdout, fs.realpathSync.native(root));
  assert.equal(linuxConf.rewriteLinuxConfRepo({ installRoot: root, ...NO_PROTECTED }).changed, false, "idempotent");
});

test("the quoting equals bash printf %q for awkward folder names", () => {
  for (const name of ["a b", "x(y)z", "it's", 'q"uote', "tab\there", "dollar$ and `tick`", "sem;colon&amp", "ünï — dash", "~tilde", "hash#x", "star*?[x]", "plain-1.2_3"]) {
    const value = `/some/dir/${name}`;
    if (/[\u0000-\u001f]/.test(value)) continue;
    const bash = spawnSync("bash", ["-c", 'printf %q "$1"', "x", value], { encoding: "utf8" }).stdout;
    const mine = linuxConf.shellQuote(value);
    const viaBash = spawnSync("bash", ["-c", `printf %s ${mine}`], { encoding: "utf8" }).stdout;
    assert.equal(viaBash, value, `bash reads ${JSON.stringify(name)} back unchanged`);
    if (!/[^\x00-\x7f]|['"\t]/.test(name)) assert.equal(mine, bash, `same as printf %q for ${JSON.stringify(name)}`);
  }
});

test("a folder inside the owner's old folder is refused and nothing is written", (t) => {
  const old = tempDir(t, "lu-conf-old-");
  const inside = path.join(old, "copy");
  fs.mkdirSync(inside);
  fs.writeFileSync(conf(inside), confText("/x"), { mode: 0o600 });
  const before = fs.readFileSync(conf(inside), "utf8");
  for (const target of [old, inside]) {
    if (target === old) fs.writeFileSync(conf(old), confText("/x"), { mode: 0o600 });
    assert.throws(() => linuxConf.rewriteLinuxConfRepo({ installRoot: target, refuseInside: [old] }), { code: "CONF_PROTECTED" });
  }
  assert.equal(fs.readFileSync(conf(inside), "utf8"), before);
  assert.equal(fs.readFileSync(conf(old), "utf8"), confText("/x"));
  assert.deepEqual(linuxConf.PROTECTED_FOLDERS, [
    "/srv/drive3/EveJS LU", "/srv/evejs-update-test",
  ], "the default protects the owner's play folder and the stock reference");
  for (const folderName of linuxConf.PROTECTED_FOLDERS) {
    assert.throws(() => linuxConf.rewriteLinuxConfRepo({ installRoot: folderName }), { code: "CONF_PROTECTED" }, folderName);
  }
});

test("the update target is the last-updated LU folder or the new named folder, by config/version.json", (t) => {
  const parent = tempDir(t, "lu-owner-");
  // (a) a folder holding a different EveJS version is refused, whatever its name says
  const wrong = ownerFolder(t, parent, "EveJS 261130.1 with LU 261204.9", { evejs: "261126.2", stamp: true });
  assert.throws(() => linuxConf.resolveTarget({ folder: wrong, expectedEvejsVersion: "261130.2" }), { code: "TARGET_VERSION" });
  // (b) a missing folder is refused and names what to do (the ask), never guessed
  assert.throws(() => linuxConf.resolveTarget({ folder: path.join(parent, "gone"), expectedEvejsVersion: "261130.2" }),
    (e) => e.code === "TARGET_MISSING" && /Name the last-updated LU folder or the new named folder/.test(e.message));
  // (c) the last-updated LU folder (its stamp is there) with the right version is accepted
  const current = ownerFolder(t, parent, "EveJS 261126.2 with LU 261201.1", { evejs: "261126.2", stamp: true });
  assert.deepEqual(linuxConf.resolveTarget({ folder: current, expectedEvejsVersion: "261126.2" }),
    { folder: fs.realpathSync.native(current), kind: "lu-install", evejsVersion: "261126.2" });
  // (d) the new named folder (no stamp yet) with the right version is accepted
  const fresh = ownerFolder(t, parent, "EveJS 261130.2 with LU 261205.1", { evejs: "261130.2" });
  assert.deepEqual(linuxConf.resolveTarget({ folder: fresh, expectedEvejsVersion: "261130.2" }),
    { folder: fs.realpathSync.native(fresh), kind: "new-named", evejsVersion: "261130.2" });
  // neither shape (a stock tree) is refused instead of being updated in place
  const stock = ownerFolder(t, parent, "EveJS-Update-Test", { evejs: "261130.2" });
  assert.throws(() => linuxConf.resolveTarget({ folder: stock, expectedEvejsVersion: "261130.2" }), { code: "TARGET_KIND" });
});

test("without a named folder the target is found by content: newest LU install or the new named folder", (t) => {
  const parent = tempDir(t, "lu-owner-");
  const old = ownerFolder(t, parent, "EveJS LU", { evejs: "261108.1", stamp: true });
  const current = ownerFolder(t, parent, "EveJS 261126.2 with LU 261201.1", { evejs: "261126.2", stamp: true });
  const past = new Date(Date.now() - 86400000);
  fs.utimesSync(path.join(old, "config", "lu-version.json"), past, past);
  fs.utimesSync(path.join(current, "config", "lu-version.json"), new Date(), new Date());
  assert.equal(linuxConf.resolveTarget({ ownerParent: parent, expectedEvejsVersion: "261126.2" }).folder, fs.realpathSync.native(current),
    "the newest LU install is the last-updated LU folder; the older rollback is not chosen");
  const fresh = ownerFolder(t, parent, "EveJS 261130.2 with LU 261205.1", { evejs: "261130.2" });
  assert.equal(linuxConf.resolveTarget({ ownerParent: parent, expectedEvejsVersion: "261130.2" }).folder, fs.realpathSync.native(fresh));
  assert.throws(() => linuxConf.resolveTarget({ ownerParent: parent, expectedEvejsVersion: "261299.1" }), { code: "TARGET_MISSING" });
});

test("more than one matching folder is refused, the ask names both, and nothing is written", (t) => {
  const parent = tempDir(t, "lu-owner-");
  const first = "EveJS 261130.2 with LU 261205.1";
  const second = "EveJS 261130.2 with LU 261205.2";
  const newNamed = ownerFolder(t, parent, first, { evejs: "261130.2" });
  const lastUpdated = ownerFolder(t, parent, second, { evejs: "261130.2", stamp: true });
  const before = [snapshot(newNamed), snapshot(lastUpdated)];
  assert.throws(() => linuxConf.resolveTarget({ ownerParent: parent, expectedEvejsVersion: "261130.2" }),
    (e) => e.code === "TARGET_AMBIGUOUS"
      && e.message.includes(path.join(parent, first)) && e.message.includes(path.join(parent, second))
      && /Name the one to update/.test(e.message));
  assert.deepEqual([snapshot(newNamed), snapshot(lastUpdated)], before, "nothing was written");
});

test("a refused own tree is never replaced by the single folder discovery would find", async (t) => {
  const parent = tempDir(t, "lu-owner-");
  // the tool runs from its own tree; here that tree is another EveJS version, so it is refused
  const ownTree = ownerFolder(t, parent, "own tree", { evejs: "261126.2" });
  const release = ownerFolder(t, parent, "release", { evejs: "261130.2" });
  // the forbidden default: a matching named folder beside the refused own tree
  const beside = ownerFolder(t, parent, "EveJS 261130.2 with LU 261205.1", { evejs: "261130.2" });
  const before = snapshot(beside);
  const update = require(path.join(repoRoot, "tools", "lu-update", "update.js"));
  const realUpdateInstall = update.updateInstall;
  const calls = [];
  update.updateInstall = async (...args) => {
    calls.push(args);
    return { ok: true, lines: [] };
  };
  const errs = [];
  try {
    const code = await updateCli.run(["update", release], {
      io: { out: () => {}, err: (line) => errs.push(line), stdin: null }, ownTree,
    });
    assert.equal(code, 2, errs.join("\n"));
    assert.match(errs.join("\n"), /is EveJS 261126\.2, but this release expects EveJS 261130\.2/);
    assert.equal(calls.length, 0, "updateInstall is never called");
  } finally {
    update.updateInstall = realUpdateInstall;
  }
  assert.deepEqual(snapshot(beside), before, "the folder discovery would have picked was not touched");
});

test("protection covers the current play folder by content; the new named folder stays the install target", (t) => {
  const parent = tempDir(t, "lu-owner-");
  const current = ownerFolder(t, parent, "EveJS 261126.2 with LU 261201.1", { evejs: "261126.2", stamp: true, withConf: true });
  // the live play folder is refused although its name is not in the old fixed list
  assert.throws(() => linuxConf.rewriteLinuxConfRepo({ installRoot: current, ownerParent: parent }), { code: "CONF_PROTECTED" });
  // a folder the tool did not write is not protected (unchanged behaviour)
  const other = ownerFolder(t, parent, "not a play folder", { evejs: "261126.2", withConf: true });
  assert.equal(linuxConf.rewriteLinuxConfRepo({ installRoot: other, ownerParent: parent }).changed, true);
  // the new named folder is the install target: its copied conf is rewritten
  const fresh = ownerFolder(t, parent, "EveJS 261130.2 with LU 261205.1", { evejs: "261130.2", withConf: true });
  assert.equal(linuxConf.rewriteLinuxConfRepo({ installRoot: fresh, ownerParent: parent }).changed, true);
  // create-receipts writes the direct-deploy receipts on the new folder before its conf is
  // rewritten (install steps 3b -> 3c): that makes it an update target, not a protected folder
  const receipted = ownerFolder(t, parent, "EveJS 261130.2 with LU 261205.2", { evejs: "261130.2", withConf: true });
  fs.mkdirSync(path.join(receipted, "_local", "living-universe-direct-deploy"), { recursive: true });
  fs.writeFileSync(path.join(receipted, "_local", "living-universe-direct-deploy", "install.json"), "{}\n");
  assert.equal(linuxConf.resolveTarget({ folder: receipted, expectedEvejsVersion: "261130.2" }).kind, "lu-install");
  assert.equal(linuxConf.rewriteLinuxConfRepo({ installRoot: receipted, ownerParent: parent }).changed, true, "step 3c still works after step 3b");
  // a named folder whose config/version.json holds another EveJS version is not re-homed
  const wrongName = ownerFolder(t, parent, "EveJS 261130.2 with LU 261205.3", { evejs: "261126.2", withConf: true });
  assert.throws(() => linuxConf.rewriteLinuxConfRepo({ installRoot: wrongName, ownerParent: parent }), { code: "CONF_VERSION" });
  // AFTER its install (the stamp is there) the new folder is protected like any LU install; it is
  // still the update target when it is chosen by name and holds the right version
  fs.writeFileSync(path.join(receipted, "config", "lu-version.json"),
    JSON.stringify({ format: 1, luRelease: "261205.2", bundle: 32, commit: "a".repeat(40), evejsVersion: "261130.2", worldDataLevel: 3 }), { mode: 0o600 });
  assert.throws(() => linuxConf.rewriteLinuxConfRepo({ installRoot: receipted, ownerParent: parent }), { code: "CONF_PROTECTED" });
  assert.equal(linuxConf.resolveTarget({ folder: receipted, expectedEvejsVersion: "261130.2" }).kind, "lu-install");
  // nothing is ever written inside a play folder
  const inside = path.join(fresh, "sub");
  fs.mkdirSync(inside);
  fs.writeFileSync(conf(inside), confText("/x"), { mode: 0o600 });
  assert.throws(() => linuxConf.rewriteLinuxConfRepo({ installRoot: inside, ownerParent: parent }), { code: "CONF_PROTECTED" });
  // the legacy names keep their old protection, including the removed play folder (protected, not "missing")
  assert.throws(() => linuxConf.rewriteLinuxConfRepo({ installRoot: "/srv/drive3/EveJS LU" }), { code: "CONF_PROTECTED" });
  const listed = linuxConf.protectedFolders({ ownerParent: parent });
  assert.ok(listed.includes(current), "the current play folder is found by its LU install");
  for (const legacy of linuxConf.PROTECTED_FOLDERS) assert.ok(listed.includes(legacy), legacy);
});

test("a missing conf, a missing or doubled EVEJS_REPO line, and a bad root are refused untouched", (t) => {
  const none = folder(t, "none");
  fs.rmSync(conf(none));
  assert.throws(() => linuxConf.rewriteLinuxConfRepo({ installRoot: none, ...NO_PROTECTED }), { code: "CONF_MISSING" });
  const missing = folder(t, "missing");
  fs.writeFileSync(conf(missing), REST);
  assert.throws(() => linuxConf.rewriteLinuxConfRepo({ installRoot: missing, ...NO_PROTECTED }), { code: "CONF_LINE" });
  const twice = folder(t, "twice");
  fs.writeFileSync(conf(twice), confText("/a") + "EVEJS_REPO=/b\n");
  const before = fs.readFileSync(conf(twice), "utf8");
  assert.throws(() => linuxConf.rewriteLinuxConfRepo({ installRoot: twice, ...NO_PROTECTED }), { code: "CONF_LINE" });
  assert.equal(fs.readFileSync(conf(twice), "utf8"), before);
  assert.throws(() => linuxConf.rewriteLinuxConfRepo({ installRoot: "relative/x", ...NO_PROTECTED }), { code: "CONF_ROOT" });
  assert.throws(() => linuxConf.rewriteLinuxConfRepo({ installRoot: path.join(none, "nope"), ...NO_PROTECTED }), { code: "CONF_ROOT" });
});

test("rewrite-linux-conf on the command line: exit 0 rewrites; a protected folder exits 2", async (t) => {
  const root = folder(t);
  const io = { out: () => {}, err: () => {} };
  assert.equal(await updateCli.run(["rewrite-linux-conf", "--install", root], { io }), 0);
  assert.match(fs.readFileSync(conf(root), "utf8"), new RegExp(`^EVEJS_REPO=${linuxConf.shellQuote(fs.realpathSync.native(root)).replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\n`));
  assert.equal(await updateCli.run(["rewrite-linux-conf", "--install", "/srv/drive3/EveJS LU"], { io }), 2);
});
