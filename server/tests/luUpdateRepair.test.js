"use strict";

// fw P5: `node tools/lu-update.js repair | undo-repair`. Design: internal-docs/DESIGN-fw-P5-repair-20261215.md.
//
// Every test builds a fake install (helpers/luUpdateFakeInstall.js: a tiny world and market made with
// node:sqlite in a temp folder) plus a fake release package that matches it. No real world or market
// is opened, no server is booted. The fault-seam row throws on any store open.

const test = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const fs = require("node:fs");
const net = require("node:net");
const { spawn } = require("node:child_process");
const path = require("node:path");

const fake = require("./helpers/luUpdateFakeInstall");
const { WORLD, MARKET, abs, writeFile, makeInstall, tempDir } = fake;

const repoRoot = path.join(__dirname, "..", "..");
const repair = require(path.join(repoRoot, "tools", "lu-update", "repair.js"));
const cli = require(path.join(repoRoot, "tools", "lu-update.js"));

const COMMIT = "a".repeat(40);
const POLICY = fs.readFileSync(path.join(repoRoot, "tools", "Updater", "update-policy.json"), "utf8");
const STAMP = { format: 1, luRelease: "261215.1", bundle: 30, commit: COMMIT, evejsVersion: "261108.1", worldDataLevel: 0 };
const PROGRAM = {
  "server/index.js": "index v1\n",
  "server/src/alpha.js": "alpha v1\n",
  "server/src/deep/beta.js": "beta v1\n",
  "tools/lu-update.js": "tool v1\n",
  "package.json": "{\"name\":\"lu\"}\n",
};
const FREE = { probePorts: async () => [], launcherRunning: () => false };

function sha(file) {
  return crypto.createHash("sha256").update(fs.readFileSync(file)).digest("hex");
}

// An install that was updated to the release, plus the matching package folder.
function setup(t, { stamp = STAMP, manifest = {} } = {}) {
  const { root } = makeInstall(t);
  const pkg = tempDir(t, "lu-repair-pkg-");
  for (const dir of [root, pkg]) {
    for (const [rel, body] of Object.entries(PROGRAM)) writeFile(dir, rel, body);
    writeFile(dir, "tools/Updater/update-policy.json", POLICY);
    writeFile(dir, "config/version.json", JSON.stringify({ evejsVersion: "261108.1", configSchemaVersion: 1 }));
    writeFile(dir, "config/lu-version.json", `${JSON.stringify(stamp, null, 2)}\n`);
  }
  const files = [...Object.keys(PROGRAM), "tools/Updater/update-policy.json", "config/version.json"];
  writeFile(root, ".evejs-installed-files.json", JSON.stringify({
    schema: "evejs.installed-files.v1", version: "261108.1", installedAt: "2026-12-15T00:00:00.000Z", files, ...manifest,
  }));
  return { root, pkg };
}

function storeState(root) {
  const out = {};
  for (const rel of [WORLD, MARKET]) {
    for (const suffix of ["", "-wal", "-shm", "-journal"]) {
      const file = abs(root, rel + suffix);
      if (fs.existsSync(file)) out[rel + suffix] = { sha: sha(file), mtime: fs.statSync(file).mtimeMs };
    }
  }
  return out;
}

test("repair restores a deleted file and names it", async (t) => {
  const { root, pkg } = setup(t);
  fs.rmSync(abs(root, "server/src/deep/beta.js"));
  const result = await repair.repairInstall(root, pkg, { yes: true, deps: FREE });
  assert.equal(result.ok, true, JSON.stringify(result.refusals));
  assert.deepEqual(result.missing, ["server/src/deep/beta.js"]);
  assert.deepEqual(result.changed, []);
  assert.equal(fs.readFileSync(abs(root, "server/src/deep/beta.js"), "utf8"), "beta v1\n");
  assert.ok(result.backup && fs.existsSync(path.join(result.backup.path, "repair.json")));
});

test("repair restores a modified file, lists extras and leaves them alone", async (t) => {
  const { root, pkg } = setup(t);
  fs.writeFileSync(abs(root, "server/src/alpha.js"), "alpha HACKED\n");
  writeFile(root, "server/src/own-notes.txt", "mine\n");
  const dry = await repair.repairInstall(root, pkg, { dryRun: true, deps: FREE });
  assert.equal(dry.ok, true);
  assert.deepEqual(dry.changed, ["server/src/alpha.js"]);
  assert.ok(dry.extra.includes("server/src/own-notes.txt"));
  assert.equal(fs.readFileSync(abs(root, "server/src/alpha.js"), "utf8"), "alpha HACKED\n", "dry run changes nothing");
  assert.equal(fs.existsSync(path.join(root, "_backup", "lu-repair")), false, "dry run makes no backup");

  const result = await repair.repairInstall(root, pkg, { yes: true, deps: FREE });
  assert.equal(result.ok, true, JSON.stringify(result.refusals));
  assert.equal(fs.readFileSync(abs(root, "server/src/alpha.js"), "utf8"), "alpha v1\n");
  assert.equal(fs.readFileSync(abs(root, "server/src/own-notes.txt"), "utf8"), "mine\n");
  // Nothing left to do: a second run reports clean and makes no backup.
  const again = await repair.repairInstall(root, pkg, { yes: true, deps: FREE });
  assert.equal(again.ok, true);
  assert.deepEqual([again.changed, again.missing], [[], []]);
  assert.equal(again.backup, undefined);
});

test("repair refuses while a server port answers (default probe) and while the launcher runs", async (t) => {
  const { root, pkg } = setup(t);
  fs.rmSync(abs(root, "server/index.js"));
  const server = net.createServer((s) => s.destroy());
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => server.close());
  writeFile(root, "config/server.json", JSON.stringify({ network: { serverPort: server.address().port } }));
  const busy = await repair.repairInstall(root, pkg, { yes: true, deps: { launcherRunning: () => false } });
  assert.equal(busy.ok, false);
  assert.equal(busy.refusals[0].code, "SERVER_RUNNING");
  assert.equal(busy.refusals[0].nothingChanged, true);

  const launcher = await repair.repairInstall(root, pkg, { yes: true, deps: { probePorts: async () => [], launcherRunning: () => true } });
  assert.equal(launcher.ok, false);
  assert.equal(launcher.refusals[0].code, "LAUNCHER_RUNNING");
  assert.equal(fs.existsSync(abs(root, "server/index.js")), false, "refused runs restore nothing");
  assert.equal(fs.existsSync(path.join(root, "_backup", "lu-repair")), false);
});

test("repair and undo-repair never open the world or market store (fault seam)", async (t) => {
  const { root, pkg } = setup(t);
  fs.rmSync(abs(root, "server/index.js"));
  fs.writeFileSync(abs(root, "server/src/alpha.js"), "alpha HACKED\n");
  const before = storeState(root);
  assert.ok(before[WORLD] && before[MARKET]);

  const sqlite = require("node:sqlite");
  const realDb = sqlite.DatabaseSync;
  const opened = [];
  const storePath = (p) => typeof p === "string" && (/\.sqlite(-wal|-shm|-journal)?$/.test(p) || p.includes("gameStore"));
  const patched = {};
  const guard = (name, pathArg) => {
    patched[name] = fs[name];
    fs[name] = function guarded(p, ...rest) {
      if (storePath(String(p))) { opened.push(`${name} ${p}`); throw new Error(`STORE TOUCHED via fs.${name}: ${p}`); }
      return patched[name].call(this, p, ...rest);
    };
  };
  for (const name of ["openSync", "readFileSync", "copyFileSync", "createReadStream", "renameSync", "rmSync", "unlinkSync", "writeFileSync"]) guard(name);
  sqlite.DatabaseSync = function fault(...args) { opened.push(`DatabaseSync ${args[0]}`); throw new Error("STORE OPENED via node:sqlite"); };
  try {
    const result = await repair.repairInstall(root, pkg, { yes: true, deps: FREE });
    assert.equal(result.ok, true, JSON.stringify(result.refusals));
    assert.equal(fs.readFileSync(abs(root, "server/index.js"), "utf8"), "index v1\n");
    const undone = await repair.undoRepair(root, { yes: true, deps: FREE });
    assert.equal(undone.ok, true, JSON.stringify(undone.refusals));
  } finally {
    sqlite.DatabaseSync = realDb;
    for (const [name, fn] of Object.entries(patched)) fs[name] = fn;
  }
  assert.deepEqual(opened, []);
  assert.deepEqual(storeState(root), before, "world and market bytes, mtimes and sidecars are identical");
  // The seam itself bites: an open through it throws.
  sqlite.DatabaseSync = function fault() { throw new Error("x"); };
  assert.throws(() => new sqlite.DatabaseSync(abs(root, WORLD)));
  sqlite.DatabaseSync = realDb;
});

test("undo-repair puts back the exact bytes of changed files and removes restored-missing files", async (t) => {
  const { root, pkg } = setup(t);
  const weird = Buffer.from([0, 255, 10, 13, 200, 1, 2, 3]);
  fs.writeFileSync(abs(root, "server/src/alpha.js"), weird);
  fs.rmSync(abs(root, "tools/lu-update.js"));
  const result = await repair.repairInstall(root, pkg, { yes: true, deps: FREE });
  assert.equal(result.ok, true, JSON.stringify(result.refusals));
  assert.equal(fs.readFileSync(abs(root, "server/src/alpha.js"), "utf8"), "alpha v1\n");
  assert.equal(fs.existsSync(abs(root, "tools/lu-update.js")), true);

  const undone = await repair.undoRepair(root, { yes: true, deps: FREE });
  assert.equal(undone.ok, true, JSON.stringify(undone.refusals));
  assert.deepEqual(fs.readFileSync(abs(root, "server/src/alpha.js")), weird);
  assert.equal(fs.existsSync(abs(root, "tools/lu-update.js")), false);
  // Undo is single-use: a second one has nothing to undo.
  const second = await repair.undoRepair(root, { yes: true, deps: FREE });
  assert.equal(second.ok, false);
  assert.equal(second.refusals[0].code, "NO_REPAIR_BACKUP");
});

test("repair refuses when no package matches the installed sha, the manifest is missing, or stamp and manifest disagree", async (t) => {
  const wrongCommit = setup(t);
  writeFile(wrongCommit.pkg, "config/lu-version.json", JSON.stringify({ ...STAMP, commit: "b".repeat(40) }));
  fs.rmSync(abs(wrongCommit.root, "server/index.js"));
  const r1 = await repair.repairInstall(wrongCommit.root, wrongCommit.pkg, { yes: true, deps: FREE });
  assert.equal(r1.refusals[0].code, "PACKAGE_MISMATCH");
  assert.equal(fs.existsSync(abs(wrongCommit.root, "server/index.js")), false);

  const noPkg = setup(t);
  const r2 = await repair.repairInstall(noPkg.root, path.join(noPkg.root, "..", "no-such-package"), { yes: true, deps: FREE });
  assert.equal(r2.refusals[0].code, "PACKAGE_NOT_FOUND");

  const noManifest = setup(t);
  fs.rmSync(abs(noManifest.root, ".evejs-installed-files.json"));
  const r3 = await repair.repairInstall(noManifest.root, noManifest.pkg, { yes: true, deps: FREE });
  assert.equal(r3.refusals[0].code, "NO_MANIFEST");

  const disagree = setup(t, { manifest: { version: "999999.9" } });
  const r4 = await repair.repairInstall(disagree.root, disagree.pkg, { yes: true, deps: FREE });
  assert.equal(r4.refusals[0].code, "STAMP_MANIFEST_MISMATCH");

  const ghost = setup(t);
  const m = JSON.parse(fs.readFileSync(abs(ghost.root, ".evejs-installed-files.json"), "utf8"));
  m.files.push("server/src/not-in-package.js");
  fs.writeFileSync(abs(ghost.root, ".evejs-installed-files.json"), JSON.stringify(m));
  const r5 = await repair.repairInstall(ghost.root, ghost.pkg, { yes: true, deps: FREE });
  assert.equal(r5.refusals[0].code, "STAMP_MANIFEST_MISMATCH");

  const noStamp = setup(t);
  fs.rmSync(abs(noStamp.root, "config/lu-version.json"));
  const r6 = await repair.repairInstall(noStamp.root, noStamp.pkg, { yes: true, deps: FREE });
  assert.equal(r6.refusals[0].code, "NO_STAMP");
  for (const r of [r1, r2, r3, r4, r5, r6]) assert.equal(r.refusals[0].nothingChanged, true);
});

test("repair needs a yes, and the CLI wires repair and undo-repair with exit codes", async (t) => {
  const { root, pkg } = setup(t);
  fs.rmSync(abs(root, "server/index.js"));
  const needs = await repair.repairInstall(root, pkg, { deps: FREE });
  assert.equal(needs.refusals[0].code, "CONFIRM_NEEDED");
  assert.equal(fs.existsSync(abs(root, "server/index.js")), false);

  const out = [];
  const io = { updateDeps: { repair: FREE }, write: (s) => out.push(s), interactive: false };
  const dry = await cli.main(["repair", pkg, "--install", root, "--dry-run"], io);
  assert.equal(dry, 0, out.join(""));
  assert.equal(fs.existsSync(abs(root, "server/index.js")), false);
  const done = await cli.main(["repair", pkg, "--install", root, "--yes"], io);
  assert.equal(done, 0, out.join(""));
  assert.equal(fs.readFileSync(abs(root, "server/index.js"), "utf8"), "index v1\n");
  const undo = await cli.main(["undo-repair", "--install", root, "--yes"], io);
  assert.equal(undo, 0, out.join(""));
  assert.equal(fs.existsSync(abs(root, "server/index.js")), false);
  const refused = await cli.main(["repair", path.join(root, "..", "nope"), "--install", root, "--yes"], io);
  assert.equal(refused, 2);
});

// ---- round 2 (FINAL review d49c4447): F1-F6 ----

function keepAlive(t, cwd, extraArgs) {
  const child = spawn(process.execPath, ["-e", "setInterval(()=>{},1000)", ...extraArgs], { cwd, stdio: "ignore" });
  t.after(() => child.kill("SIGKILL"));
  return new Promise((resolve) => setTimeout(() => resolve(child), 300));
}
const NOPORTS = { probePorts: async () => [] }; // real process scan, no port probe

test("F1 repair refuses for a Linux-launcher game server (cwd <install>/server, arg '.') and the launcher script, with no port bound", async (t) => {
  const a = setup(t);
  fs.writeFileSync(abs(a.root, "server/src/alpha.js"), "alpha HACKED\n");
  await keepAlive(t, path.join(a.root, "server"), ["."]);
  const r1 = await repair.repairInstall(a.root, a.pkg, { yes: true, deps: NOPORTS });
  assert.equal(r1.ok, false, "a node process with cwd inside the install blocks the repair");
  assert.equal(r1.refusals[0].code, "LAUNCHER_RUNNING");
  assert.equal(fs.readFileSync(abs(a.root, "server/src/alpha.js"), "utf8"), "alpha HACKED\n");

  const b = setup(t);
  fs.writeFileSync(abs(b.root, "server/src/alpha.js"), "alpha HACKED\n");
  await keepAlive(t, tempDir(t, "lu-repair-other-"), [path.join(b.root, "evejs-linux-launcher.sh")]);
  const r2 = await repair.repairInstall(b.root, b.pkg, { yes: true, deps: NOPORTS });
  assert.equal(r2.refusals[0].code, "LAUNCHER_RUNNING", "the launcher script name is matched");

  // Control: an unrelated node process elsewhere does not block.
  const c = setup(t);
  fs.writeFileSync(abs(c.root, "server/src/alpha.js"), "alpha HACKED\n");
  await keepAlive(t, tempDir(t, "lu-repair-other-"), []);
  const r3 = await repair.repairInstall(c.root, c.pkg, { yes: true, deps: NOPORTS });
  assert.equal(r3.ok, true, JSON.stringify(r3.refusals));
});

test("F1 the launcher's .pids files: a live pid blocks, a dead pid does not", async (t) => {
  const a = setup(t);
  fs.writeFileSync(abs(a.root, "server/src/alpha.js"), "alpha HACKED\n");
  const child = await keepAlive(t, tempDir(t, "lu-repair-other-"), []);
  writeFile(a.root, "logs/launcher-linux/.pids/market.pid", `${child.pid}\n`);
  const live = await repair.repairInstall(a.root, a.pkg, { yes: true, deps: NOPORTS });
  assert.equal(live.refusals[0].code, "LAUNCHER_RUNNING");
  child.kill("SIGKILL");
  await new Promise((resolve) => child.once("exit", resolve));
  const dead = await repair.repairInstall(a.root, a.pkg, { yes: true, deps: NOPORTS });
  assert.equal(dead.ok, true, JSON.stringify(dead.refusals));
});

test("F2 undo-repair refuses after the install moved to another release or a repaired file was edited", async (t) => {
  const { root, pkg } = setup(t);
  fs.writeFileSync(abs(root, "server/src/alpha.js"), "alpha HACKED\n");
  assert.equal((await repair.repairInstall(root, pkg, { yes: true, deps: FREE })).ok, true);
  writeFile(root, "config/lu-version.json", JSON.stringify({ ...STAMP, luRelease: "261220.1", commit: "c".repeat(40) }));
  fs.writeFileSync(abs(root, "server/src/alpha.js"), "alpha v2 (next release)\n");
  const stale = await repair.undoRepair(root, { yes: true, deps: FREE });
  assert.equal(stale.ok, false);
  assert.equal(stale.refusals[0].code, "REPAIR_STALE");
  assert.equal(stale.refusals[0].nothingChanged, true);
  assert.equal(fs.readFileSync(abs(root, "server/src/alpha.js"), "utf8"), "alpha v2 (next release)\n");

  const edited = setup(t);
  fs.rmSync(abs(edited.root, "server/src/alpha.js"));
  assert.equal((await repair.repairInstall(edited.root, edited.pkg, { yes: true, deps: FREE })).ok, true);
  fs.writeFileSync(abs(edited.root, "server/src/alpha.js"), "edited after repair\n");
  const r = await repair.undoRepair(edited.root, { yes: true, deps: FREE });
  assert.equal(r.refusals[0].code, "REPAIR_STALE");
  assert.equal(fs.readFileSync(abs(edited.root, "server/src/alpha.js"), "utf8"), "edited after repair\n");
});

test("F3 a full install holds the runtime package.json: not changed, not replaced by the checkout one", async (t) => {
  const { root, pkg } = setup(t);
  const fullTree = require(path.join(repoRoot, "tools", "lu-update", "fullTree.js"));
  const dev = `${JSON.stringify({ name: "lu", scripts: { prepare: "node tools/install-hooks.js", start: "node ." } }, null, 2)}\n`;
  writeFile(pkg, "package.json", dev);
  fs.rmSync(abs(root, "_local/evejs-linux-integrated-lu/install.json"));
  writeFile(root, "_local/lu-install/install.json", JSON.stringify({ schema: "lu.full-install.v1", sourceCommit: COMMIT, bundle: 30 }));
  const runtime = fullTree.runtimePackageJson(abs(pkg, "package.json"));
  writeFile(root, "package.json", runtime);
  const dry = await repair.repairInstall(root, pkg, { dryRun: true, deps: FREE });
  assert.deepEqual([dry.changed, dry.missing], [[], []], "a healthy full install is clean");
  fs.rmSync(abs(root, "package.json"));
  assert.equal((await repair.repairInstall(root, pkg, { yes: true, deps: FREE })).ok, true);
  assert.equal(fs.readFileSync(abs(root, "package.json"), "utf8"), runtime, "restored as the runtime package.json");
});

test("F4 a deleted update-policy.json is restored, not a throw", async (t) => {
  const { root, pkg } = setup(t);
  fs.rmSync(abs(root, "tools/Updater/update-policy.json"));
  const r = await repair.repairInstall(root, pkg, { yes: true, deps: FREE });
  assert.equal(r.ok, true, JSON.stringify(r.refusals));
  assert.deepEqual(r.missing, ["tools/Updater/update-policy.json"]);
  assert.equal(fs.existsSync(abs(root, "tools/Updater/update-policy.json")), true);
  const both = setup(t);
  fs.rmSync(abs(both.root, "tools/Updater/update-policy.json"));
  fs.rmSync(abs(both.pkg, "tools/Updater/update-policy.json"));
  const none = await repair.repairInstall(both.root, both.pkg, { yes: true, deps: FREE });
  assert.equal(none.ok, false);
  assert.equal(none.refusals[0].nothingChanged, true);
});

test("F5 a run that fails before its journal exists leaves no folder and does not point at an older repair", async (t) => {
  if (typeof process.getuid === "function" && process.getuid() === 0) return;
  const { root, pkg } = setup(t);
  fs.writeFileSync(abs(root, "server/src/alpha.js"), "alpha HACKED\n");
  const first = await repair.repairInstall(root, pkg, { yes: true, deps: FREE });
  assert.equal(first.ok, true);
  fs.writeFileSync(abs(root, "server/src/deep/beta.js"), "beta HACKED\n");
  fs.chmodSync(abs(root, "server/src/deep/beta.js"), 0o000);
  t.after(() => { try { fs.chmodSync(abs(root, "server/src/deep/beta.js"), 0o644); } catch { /* gone */ } });
  const r = await repair.repairInstall(root, pkg, { yes: true, deps: FREE });
  assert.equal(r.ok, false);
  assert.equal(r.refusals[0].nothingChanged, true, "nothing was replaced before the journal");
  assert.equal(fs.readdirSync(path.join(root, "_backup", "lu-repair")).length, 1, "only the first repair's folder is left");
});

test("F6 a real folder where a file belongs refuses and is not deleted", async (t) => {
  const { root, pkg } = setup(t);
  fs.rmSync(abs(root, "server/src/alpha.js"));
  fs.mkdirSync(abs(root, "server/src/alpha.js"));
  writeFile(root, "server/src/alpha.js/keep.txt", "mine\n");
  const r = await repair.repairInstall(root, pkg, { yes: true, deps: FREE });
  assert.equal(r.ok, false);
  assert.equal(r.refusals[0].nothingChanged, true);
  assert.equal(fs.readFileSync(abs(root, "server/src/alpha.js/keep.txt"), "utf8"), "mine\n");
});

test("G1 a cut-off undo-repair can be run again: files already put back are accepted, the rest are undone", async (t) => {
  const { root, pkg } = setup(t);
  fs.writeFileSync(abs(root, "server/src/alpha.js"), "alpha HACKED\n");
  fs.writeFileSync(abs(root, "server/src/deep/beta.js"), "beta HACKED\n");
  assert.equal((await repair.repairInstall(root, pkg, { yes: true, deps: FREE })).ok, true);
  const deepDir = abs(root, "server/src/deep");
  fs.chmodSync(deepDir, 0o555);
  let cut;
  try { cut = await repair.undoRepair(root, { yes: true, deps: FREE }); } finally { fs.chmodSync(deepDir, 0o755); }
  assert.equal(cut.ok, false);
  assert.equal(cut.refusals[0].code, "UNDO_REPAIR_FAILED");
  assert.equal(fs.readFileSync(abs(root, "server/src/alpha.js"), "utf8"), "alpha HACKED\n", "file 1 was already put back");
  const again = await repair.undoRepair(root, { yes: true, deps: FREE });
  assert.equal(again.ok, true, JSON.stringify(again.refusals));
  assert.equal(fs.readFileSync(abs(root, "server/src/alpha.js"), "utf8"), "alpha HACKED\n");
  assert.equal(fs.readFileSync(abs(root, "server/src/deep/beta.js"), "utf8"), "beta HACKED\n");
});

test("m13 repair checks again after it holds the run lock: a server that comes up in between refuses and changes nothing", async (t) => {
  const { root, pkg } = setup(t);
  fs.rmSync(abs(root, "server/index.js"));
  let calls = 0;
  const deps = { probePorts: async () => (++calls === 1 ? [] : [{ port: 9999 }]), launcherRunning: () => false };
  const r = await repair.repairInstall(root, pkg, { yes: true, deps });
  assert.equal(calls, 2, "the port probe ran before and after the lock");
  assert.equal(r.ok, false);
  assert.equal(r.refusals[0].code, "SERVER_RUNNING");
  assert.equal(fs.existsSync(abs(root, "server/index.js")), false, "nothing restored");
  assert.equal(fs.existsSync(path.join(root, "_backup", "lu-repair")), false);
});

// Join item (P5 + P8): repair and undo-repair keep the launcher's install receipt consistent with the
// files, the way update and undo-update do. The launcher refuses a folder whose receipt setup_sha256
// differs from the sha256 of tools/Setup/Setup-EvEJS.ps1 (launcherReceipt.js).
const RECEIPT = ".evejs-lu-prototype-install.json";
const SETUP = "tools/Setup/Setup-EvEJS.ps1";
const sha256 = (text) => crypto.createHash("sha256").update(text).digest("hex");

function launcherSetup(t, receiptSetupText) {
  const { root, pkg } = setup(t);
  for (const dir of [root, pkg]) writeFile(dir, SETUP, "setup v1\n");
  const manifestFile = abs(root, ".evejs-installed-files.json");
  const manifest = JSON.parse(fs.readFileSync(manifestFile, "utf8"));
  manifest.files.push(SETUP);
  fs.writeFileSync(manifestFile, JSON.stringify(manifest));
  const original = {
    target: root, commit: COMMIT, archive_sha256: "c".repeat(64), setup_sha256: sha256(receiptSetupText),
    repository: "Daghie/living-universe-legacy", branch: "dev", schema: "evejs-lu-prototype-install.v1",
    source: "package", package_name: "lu-dev.zip", package_sha256_verified: true,
  };
  writeFile(root, RECEIPT, `${JSON.stringify(original, null, 2)}\n`);
  return { root, pkg, original };
}

function receiptMatchesSetup(root) {
  const data = JSON.parse(fs.readFileSync(abs(root, RECEIPT), "utf8"));
  return data.setup_sha256 === sha(abs(root, SETUP));
}

test("J1 repair on a launcher-target folder keeps its receipt consistent with the restored setup script", async (t) => {
  const { root, pkg, original } = launcherSetup(t, "an older setup\n"); // a receipt that does not match the package's script
  fs.writeFileSync(abs(root, SETUP), "setup HACKED\n");
  const result = await repair.repairInstall(root, pkg, { yes: true, deps: FREE });
  assert.equal(result.ok, true, JSON.stringify(result.refusals));
  assert.equal(fs.readFileSync(abs(root, SETUP), "utf8"), "setup v1\n");
  assert.ok(receiptMatchesSetup(root), "the receipt's setup_sha256 follows the file the repair put back");
  const after = JSON.parse(fs.readFileSync(abs(root, RECEIPT), "utf8"));
  for (const key of Object.keys(original)) if (key !== "setup_sha256") assert.deepEqual(after[key], original[key], `${key} is kept`);
});

test("J2 undo-repair puts the pre-repair receipt back byte for byte; a hacked script is not made launcher-accepted", async (t) => {
  const { root, pkg } = launcherSetup(t, "an older setup\n"); // receipt that did not match the package's script
  fs.writeFileSync(abs(root, SETUP), "setup HACKED\n");
  const bytes = fs.readFileSync(abs(root, RECEIPT));
  assert.equal((await repair.repairInstall(root, pkg, { yes: true, deps: FREE })).ok, true);
  assert.ok(receiptMatchesSetup(root), "repair made the receipt follow the script it restored");
  const undo = await repair.undoRepair(root, { yes: true, deps: FREE });
  assert.equal(undo.ok, true, JSON.stringify(undo.refusals));
  assert.equal(fs.readFileSync(abs(root, SETUP), "utf8"), "setup HACKED\n");
  assert.deepEqual(fs.readFileSync(abs(root, RECEIPT)), bytes, "the receipt is the exact pre-repair bytes");
  assert.equal(receiptMatchesSetup(root), false, "the hacked script is NOT accepted by the launcher after repair + undo-repair");
});

test("J2b a receipt that already matched is left untouched by repair, and undo-repair keeps it byte-equal", async (t) => {
  const { root, pkg } = launcherSetup(t, "setup v1\n");
  fs.writeFileSync(abs(root, SETUP), "setup HACKED\n");
  const bytes = fs.readFileSync(abs(root, RECEIPT));
  assert.equal((await repair.repairInstall(root, pkg, { yes: true, deps: FREE })).ok, true);
  assert.deepEqual(fs.readFileSync(abs(root, RECEIPT)), bytes);
  assert.equal((await repair.undoRepair(root, { yes: true, deps: FREE })).ok, true);
  assert.deepEqual(fs.readFileSync(abs(root, RECEIPT)), bytes);
  assert.equal(receiptMatchesSetup(root), false);
});

test("J3 a folder without the launcher receipt never gets one from repair or undo-repair", async (t) => {
  const { root, pkg } = setup(t);
  fs.writeFileSync(abs(root, "server/src/alpha.js"), "alpha HACKED\n");
  assert.equal((await repair.repairInstall(root, pkg, { yes: true, deps: FREE })).ok, true);
  assert.equal((await repair.undoRepair(root, { yes: true, deps: FREE })).ok, true);
  assert.equal(fs.existsSync(abs(root, RECEIPT)), false);
});
