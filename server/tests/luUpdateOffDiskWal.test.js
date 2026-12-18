"use strict";

// FW5 off-disk wal fix (proof-spec review f8de5fbd): the second (off-disk) copy of a fast
// class byte snapshot must carry the snapshot's -wal sidecars, manifest-driven and byte-hashed,
// or the "safety copy" lacks committed pages. Real backup / restore / hotBackup modules.
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { DatabaseSync } = require("node:sqlite");

const F = require("./helpers/luUpdateP5Fakes");
const { WORLD, abs, makeInstall, fakeDeps, nextNow, sha, tempDir } = F;

const repoRoot = path.join(__dirname, "..", "..");
const hotBackup = require(path.join(repoRoot, "tools", "lu-update", "hotBackup.js"));
const realBackup = require(path.join(repoRoot, "tools", "lu-update", "backup.js"));
const realInventory = require(path.join(repoRoot, "tools", "lu-update", "inventory.js"));
const realRestore = require(path.join(repoRoot, "tools", "lu-update", "restore.js"));

async function snapshotWithWal(t, { withWal = true } = {}) {
  const root = makeInstall(t);
  const deps = fakeDeps();
  let reader = null;
  if (withWal) {
    // A held read snapshot keeps the writer's close from checkpointing the -wal away.
    reader = new DatabaseSync(abs(root, WORLD));
    reader.exec("BEGIN");
    reader.prepare("SELECT count(*) FROM characters").get();
    const writer = new DatabaseSync(abs(root, WORLD));
    writer.prepare("INSERT INTO characters VALUES ('140000009', '{\"name\":\"WalOnly\"}')").run();
    writer.close();
  }
  const made = await hotBackup.createFastSnapshot(root, { now: nextNow(),
    deps: { buildInventory: deps.inventory.buildInventory, checkDiskSpace: deps.inventory.checkDiskSpace, readWorldLevel: deps.worldLevel.readWorldLevel } });
  assert.equal(made.ok, true, JSON.stringify(made.refusals));
  const walFile = `${abs(root, WORLD)}-wal`;
  const hasWal = fs.existsSync(walFile) && fs.statSync(walFile).size > 0;
  assert.equal(hasWal, withWal, "the fixture has (or lacks) a non-empty -wal as asked");
  return { root, deps, made, walFile, close: () => { if (reader) { reader.close(); reader = null; } } };
}

test("(o1) the second copy has the -wal with the same sha as the primary snapshot", async (t) => {
  const s = await snapshotWithWal(t);
  try {
    const second = tempDir(t, "lu-second");
    const copied = await realBackup.copyToSecondFolder(s.made.backup.path, second, s.made.backup.manifest);
    assert.equal(copied.ok, true, copied.reason);
    const primaryWal = `${abs(path.join(s.made.backup.path, "data"), WORLD)}-wal`;
    const secondWal = `${abs(path.join(copied.path, "data"), WORLD)}-wal`;
    assert.equal(fs.existsSync(secondWal), true, "the off-disk copy has the -wal");
    assert.equal(sha(secondWal), sha(primaryWal));
    assert.equal(sha(secondWal), sha(s.walFile));
    // The copy's verify re-hashes it: rot in the second -wal is caught.
    fs.appendFileSync(secondWal, "rot");
    const bad = await realBackup.verifyBackup(copied.path);
    assert.equal(bad.ok, false);
    assert.ok(bad.problems.some((p) => p.path === `${WORLD}-wal`), JSON.stringify(bad.problems));
  } finally { s.close(); }
});

test("(o2) restore from the second copy alone brings back main + wal byte-equal to the source", async (t) => {
  const s = await snapshotWithWal(t);
  try {
    const second = tempDir(t, "lu-second");
    const copied = await realBackup.copyToSecondFolder(s.made.backup.path, second, s.made.backup.manifest);
    assert.equal(copied.ok, true, copied.reason);
    const mainSha = sha(abs(s.root, WORLD));
    const walSha = sha(s.walFile);
    s.close();
    // Lose the primary backup and damage the live store, then restore from the second copy only.
    fs.rmSync(s.made.backup.path, { recursive: true, force: true });
    const db = new DatabaseSync(abs(s.root, WORLD));
    db.prepare("UPDATE characters SET json = '{\"name\":\"Played\"}'").run();
    db.close();
    fs.rmSync(`${abs(s.root, WORLD)}-wal`, { force: true });
    fs.rmSync(`${abs(s.root, WORLD)}-shm`, { force: true });
    const base = fakeDeps();
    const result = await realRestore.restoreBackup(s.root, copied.path, { now: nextNow(), safetyBackup: false, deps: {
      detectInstallShape: base.inventory.detectInstallShape, buildInventory: realInventory.buildInventory,
      checkServersStopped: async () => ({ ok: true, ports: [], leases: [], worldChecked: true, refusals: [] }),
      checkDiskSpace: base.inventory.checkDiskSpace, checkWorldLevel: null } });
    assert.equal(result.ok, true, JSON.stringify(result.refusals));
    assert.equal(sha(abs(s.root, WORLD)), mainSha, "main bytes restored");
    assert.equal(sha(`${abs(s.root, WORLD)}-wal`), walSha, "wal bytes restored");
  } finally { s.close(); }
});

test("(o3) kit-lite check: every second-copy file sha equals the primary's, -wal included", async (t) => {
  const s = await snapshotWithWal(t);
  try {
    const second = tempDir(t, "lu-second");
    const copied = await realBackup.copyToSecondFolder(s.made.backup.path, second, s.made.backup.manifest);
    assert.equal(copied.ok, true, copied.reason);
    const manifest = s.made.backup.manifest;
    const pairs = [];
    for (const e of manifest.entries) {
      if (e.type !== "file") continue;
      pairs.push(e.path);
      for (const side of e.sidecars || []) pairs.push(`${e.path}${side.suffix}`);
    }
    assert.ok(pairs.some((p) => p.endsWith("-wal")), "a -wal is part of the checked set");
    for (const rel of pairs) {
      const a = abs(path.join(s.made.backup.path, "data"), rel);
      const b = abs(path.join(copied.path, "data"), rel);
      assert.equal(sha(b), sha(a), `${rel}: off-disk sha == primary`);
    }
  } finally { s.close(); }
});

test("(o4) no -wal: the second copy is unchanged (no sidecar files appear) and verifies", async (t) => {
  const s = await snapshotWithWal(t, { withWal: false });
  const second = tempDir(t, "lu-second");
  const copied = await realBackup.copyToSecondFolder(s.made.backup.path, second, s.made.backup.manifest);
  assert.equal(copied.ok, true, copied.reason);
  const walls = [];
  const walk = (d) => { for (const n of fs.readdirSync(d, { withFileTypes: true })) { const p = path.join(d, n.name); if (n.isDirectory()) walk(p); else if (/-(wal|shm)$/.test(n.name)) walls.push(p); } };
  walk(copied.path);
  assert.deepEqual(walls, []);
  assert.equal((await realBackup.verifyBackup(copied.path)).ok, true);
});

// ---- the fast class honours the configured backup-folder (coord decision 16 Dec) -------------------

const updateMod = require(path.join(repoRoot, "tools", "lu-update", "update.js"));
const { makePackage, publishFixtureReady } = F;

async function fastRun(t, { second, withWal = true }) {
  const root = makeInstall(t);
  const deps = fakeDeps();
  let reader = null;
  if (withWal) {
    reader = new DatabaseSync(abs(root, WORLD));
    reader.exec("BEGIN");
    reader.prepare("SELECT count(*) FROM characters").get();
    const writer = new DatabaseSync(abs(root, WORLD));
    writer.prepare("INSERT INTO characters VALUES ('140000009', '{\"name\":\"WalOnly\"}')").run();
    writer.close();
  }
  if (second !== undefined) assert.equal(realBackup.writeSettings(root, { secondBackupFolder: second }).ok, true);
  const result = await updateMod.updateInstall(root, makePackage(t), { yes: true, deps, now: nextNow(), log: () => {} });
  if (reader) reader.close();
  return { root, deps, result };
}
const programOf = (backupPath) => JSON.parse(fs.readFileSync(path.join(backupPath, "program.json"), "utf8"));
const pinnedNow = (deps, root, name) => deps.backup.listBackups(root).find((b) => b.name === name).pinned;

test("(f1) fast update with a backup-folder: a verified second copy (with its -wal) exists, timed as 'second-copy'", async (t) => {
  const second = tempDir(t, "lu-second");
  const { result } = await fastRun(t, { second });
  assert.equal(result.ok, true, JSON.stringify(result.refusals));
  assert.equal(result.fast, true);
  const copy = path.join(second, result.backup.name);
  assert.equal((await realBackup.verifyBackup(copy)).ok, true);
  const wal = `${abs(path.join(result.backup.path, "data"), WORLD)}-wal`;
  assert.equal(fs.existsSync(wal), true, "the primary snapshot has a -wal");
  assert.equal(sha(`${abs(path.join(copy, "data"), WORLD)}-wal`), sha(wal));
  const step = (result.steps || []).find((s) => s.step === "second-copy");
  assert.ok(step && typeof step.ms === "number", JSON.stringify(result.steps));
  assert.equal(programOf(result.backup.path).secondCopy.ok, true);
});

test("(f2) second copy fails: warning, primary stays pinned, confirm-update refuses until a copy verifies", async (t) => {
  const blocker = path.join(tempDir(t, "lu-blocker"), "file");
  fs.writeFileSync(blocker, "not a folder");
  const { root, deps, result } = await fastRun(t, { second: path.join(blocker, "sub") });
  assert.equal(result.ok, true, JSON.stringify(result.refusals));
  assert.ok(result.warnings.some((w) => /second copy .* failed/.test(w)), JSON.stringify(result.warnings));
  assert.equal(pinnedNow(deps, root, result.backup.name), true);
  await publishFixtureReady(root);
  const refused = await updateMod.confirmUpdate(root, { deps });
  assert.equal(refused.refusals[0].code, "SECOND_COPY_MISSING", JSON.stringify(refused));
  assert.equal(pinnedNow(deps, root, result.backup.name), true, "never released while the second copy is missing");
  assert.ok(fs.existsSync(result.backup.path), "the primary was not pruned");
  // The folder is fixed: confirm retries the copy, then releases.
  const good = tempDir(t, "lu-second");
  assert.equal(realBackup.writeSettings(root, { secondBackupFolder: good }).ok, true);
  const confirmed = await updateMod.confirmUpdate(root, { deps });
  assert.equal(confirmed.phase, "confirmed", JSON.stringify(confirmed));
  assert.equal(pinnedNow(deps, root, result.backup.name), false);
  assert.equal((await realBackup.verifyBackup(path.join(good, result.backup.name))).ok, true);
});

test("(f3) no backup-folder: no second-copy step, no requirement, confirm as before", async (t) => {
  const { root, deps, result } = await fastRun(t, {});
  assert.equal(result.ok, true, JSON.stringify(result.refusals));
  assert.equal((result.steps || []).some((s) => s.step === "second-copy"), false);
  assert.equal(programOf(result.backup.path).secondCopy, null);
  await publishFixtureReady(root);
  assert.equal((await updateMod.confirmUpdate(root, { deps })).phase, "confirmed");
});
