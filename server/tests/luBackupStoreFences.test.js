"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const crypto = require("node:crypto");
const { DatabaseSync } = require("node:sqlite");
const fake = require("./helpers/luUpdateFakeInstall");
const { WORLD, MARKET, abs, writeFile, makeInstall, nextNow } = fake;
const backup = require("../../tools/lu-update/backup");
const restore = require("../../tools/lu-update/restore");
const storeFence = require("../../tools/lu-update/storeFence");
const runState = require("../../tools/lu-update/state");
const localUpdate = require("../../tools/lu-update/update");
const backend = path.resolve(process.env.LU_WORLD_UPGRADE_CODE_ROOT || path.join(__dirname, "../.."));
const recovery = require(path.join(backend, "tools/lu-update/update"));
const guard = require("../../tools/lu-update/guard");
const EXTRA = "_local/custom/additional.sqlite";
const SETTINGS = "_local/lu-update/settings.json";

function db(file, run) {
  const connection = new DatabaseSync(file);
  try { return run(connection); } finally { connection.close(); }
}
function fixture(t) {
  const { root } = makeInstall(t);
  fs.mkdirSync(path.dirname(abs(root, EXTRA)), { recursive: true });
  db(abs(root, EXTRA), connection => connection.exec("CREATE TABLE progress(owner TEXT PRIMARY KEY,quantity INTEGER); INSERT INTO progress VALUES('npc-corp',7)"));
  const deps = fake.stubDeps();
  const buildInventory = deps.buildInventory;
  deps.buildInventory = (root, options) => {
    const inventory = buildInventory(root, options);
    inventory.entries = inventory.entries.filter(entry => entry.path !== "server/program.js");
    for (const rel of [EXTRA, SETTINGS]) if (fs.existsSync(abs(root, rel)) && !inventory.entries.some(entry => entry.path === rel)) {
      const stat = fs.statSync(abs(root, rel));
      inventory.entries.push({ path: rel, absPath: abs(root, rel), type: "file", linkTarget: null,
        size: stat.size, category: rel === EXTRA ? "world-extension" : "settings", sqlite: rel === EXTRA ? "main" : null,
        sqliteMain: null, copyMethod: rel === EXTRA ? "vacuum-into" : "copy" });
    }
    inventory.entries.sort((a, b) => a.path.localeCompare(b.path));
    return inventory;
  };
  const files = [WORLD, MARKET, EXTRA].map(rel => abs(root, rel));
  const business = () => files.map((file, n) => db(file, c => c.prepare(n === 0
    ? "SELECT * FROM characters ORDER BY key" : n === 1 ? "SELECT * FROM orders ORDER BY id" : "SELECT * FROM progress ORDER BY owner").all()));
  const play = () => {
    db(files[0], c => c.exec("UPDATE characters SET json='after play'"));
    db(files[1], c => c.exec("UPDATE orders SET price=99"));
    db(files[2], c => c.exec("UPDATE progress SET quantity=77"));
  };
  const take = async options => {
    const result = await backup.createBackup(root, { deps, now: nextNow(), ...options });
    assert.equal(result.ok, true, JSON.stringify(result));
    return result.backup;
  };
  return { root, deps, files, business, play, take };
}

test("backup fences all three stores together and clears only its own maintenance row in every clone", async t => {
  const f = fixture(t), before = f.business();
  let checked = false;
  const saved = await f.take({ onStep(step) {
    if (step !== "leased") return;
    checked = true;
    for (const file of [f.files[0], f.files[2]]) {
      const writer = storeFence.acquireStoreFence(file, { ownerRole: "market", exclusive: false });
      assert.equal(writer.ok, false);
      assert.equal(writer.refusals[0].code, "LEASE_ACTIVE");
    }
    db(f.files[1], connection => {
      assert.throws(() => connection.exec("BEGIN IMMEDIATE"), error => (error.errcode & 0xff) === 5);
    });
  } });
  assert.equal(checked, true);
  assert.deepEqual(f.business(), before);
  for (const rel of [WORLD, MARKET, EXTRA]) {
    const copy = abs(path.join(saved.path, "data"), rel);
    assert.equal(db(copy, c => c.prepare("SELECT active FROM _persistence_owners WHERE owner_role='maintenance'").get().active), 0);
    assert.equal(db(abs(f.root, rel), c => c.prepare("SELECT active FROM _persistence_owners WHERE owner_role='maintenance'").get().active), 0);
  }
});

test("backup reuses caller fences for every store and leaves their ownership intact", async t => {
  const f = fixture(t), leases = f.files.map(file => storeFence.acquireStoreFence(file));
  try {
    const saved = await f.take({ lease: leases[0], leases });
    for (const lease of leases) assert.equal(lease.assertHeld(), true);
    for (const rel of [WORLD, MARKET, EXTRA]) assert.equal(db(abs(path.join(saved.path, "data"), rel),
      c => c.prepare("SELECT active FROM _persistence_owners WHERE owner_role='maintenance'").get().active), 0);
  } finally { for (const lease of leases) lease.release(); }
});

test("a rolled-back restore never releases the caller's provided store fences", async t => {
  const f = fixture(t), saved = await f.take();
  f.play();
  const before = f.business(), leases = f.files.map(file => storeFence.acquireStoreFence(file));
  try {
    const result = await restore.restoreBackup(f.root, saved.path, { deps: f.deps, leases, lease: leases[0],
      safetyBackup: false, onStep(step, info) { if (step === "swap" && info.path === MARKET) throw new Error("rollback under caller fences"); } });
    assert.equal(result.ok, false);
    assert.deepEqual(f.business(), before);
    for (const lease of leases) assert.equal(lease.assertHeld(), true);
  } finally { for (const lease of leases) lease.release(); }
});

test("a pre-port market writer refuses backup and restore before any business data changes", async t => {
  const f = fixture(t), saved = await f.take();
  f.play();
  const before = f.business();
  const writer = storeFence.acquireStoreFence(f.files[1], { ownerRole: "market", exclusive: false });
  try {
    assert.equal(writer.ok, true);
    const snapshot = await backup.createBackup(f.root, { deps: f.deps, now: nextNow() });
    assert.equal(snapshot.ok, false);
    assert.equal(snapshot.refusals[0].code, "LEASE_ACTIVE");
    const reverted = await restore.restoreBackup(f.root, saved.path, { deps: f.deps });
    assert.equal(reverted.ok, false);
    assert.equal(reverted.refusals[0].code, "LEASE_ACTIVE");
    assert.deepEqual(f.business(), before);
    assert.equal(runState.readState(f.root), null);
    assert.equal(writer.assertHeld(), true);
  } finally { writer.release(); }
});

test("a missing restore target created by a racing market writer is fenced rather than overwritten", async t => {
  const f = fixture(t), saved = await f.take(), before = f.business();
  fs.rmSync(f.files[1]);
  const originalInventory = f.deps.buildInventory;
  let writer = null;
  const deps = { ...f.deps, buildInventory(root, options) {
    const inventory = originalInventory(root, options);
    if (!writer) {
      assert.equal(inventory.entries.some(entry => entry.path === MARKET), false);
      db(f.files[1], c => c.exec("CREATE TABLE orders(id INTEGER PRIMARY KEY,price REAL);INSERT INTO orders VALUES(1,404)"));
      writer = storeFence.acquireStoreFence(f.files[1], { ownerRole: "market", exclusive: false });
      assert.equal(writer.ok, true);
    }
    return inventory;
  } };
  try {
    const result = await restore.restoreBackup(f.root, saved.path, { deps, safetyBackup: false });
    assert.equal(result.ok, false, JSON.stringify(result));
    assert.equal(result.refusals[0].code, "LEASE_ACTIVE");
    assert.equal(writer.assertHeld(), true);
    assert.equal(f.business()[1][0].price, 404);
    assert.deepEqual(f.business()[0], before[0]);
    assert.deepEqual(f.business()[2], before[2]);
    assert.equal(runState.readState(f.root), null);
  } finally { writer?.release(); }
});

test("a lease lost after copying prevents certification of a partial-time snapshot", async t => {
  const f = fixture(t);
  const result = await backup.createBackup(f.root, { deps: f.deps, now: nextNow(), onStep(step) {
    if (step === "copied") db(f.files[2], c => c.exec("UPDATE _persistence_owners SET lease_expires_at=0 WHERE owner_role='maintenance'"));
  } });
  assert.equal(result.ok, false);
  assert.equal(result.refusals[0].code, "BACKUP_FAILED");
  assert.match(result.refusals[0].message, /expired/);
  assert.equal(backup.listBackups(f.root).length, 0);
});

test("an unsafe SQLite inventory path is refused before adding owner metadata to its target", async t => {
  const f = fixture(t), file = abs(f.root, "private/sentinel.sqlite");
  fs.mkdirSync(path.dirname(file), { recursive: true });
  db(file, c => c.exec("CREATE TABLE sentinel(value TEXT); INSERT INTO sentinel VALUES('kept')"));
  const bytes = fs.readFileSync(file), originalInventory = f.deps.buildInventory;
  const result = await backup.createBackup(f.root, { deps: { ...f.deps, buildInventory(root, options) {
    const inventory = originalInventory(root, options);
    inventory.entries = inventory.entries.filter(entry => entry.path !== "private/sentinel.sqlite");
    inventory.entries.push({ path: `../${path.basename(root)}/private/sentinel.sqlite`, type: "file", sqlite: "main", copyMethod: "vacuum-into" });
    return inventory;
  } } });
  assert.equal(result.ok, false);
  assert.equal(result.refusals[0].details.errorCode, "UNSAFE_PATH");
  assert.deepEqual(fs.readFileSync(file), bytes);
});

test("restore protects safety snapshots and all swap boundaries with one durable journal", async t => {
  const f = fixture(t), before = f.business(), saved = await f.take();
  f.play();
  const boundaries = [];
  const result = await restore.restoreBackup(f.root, saved.path, { deps: f.deps, now: nextNow(), onStep(step) {
    if (!["safety-backup", "staged", "swap", "swapped", "installed-verified", "committed"].includes(step)) return;
    boundaries.push(step);
    assert.notEqual(runState.readState(f.root), null, step);
    assert.equal(guard.checkServerStart({ installRoot: f.root, worldPath: f.files[0] }).reason, "run-unfinished", step);
    if (step === "safety-backup" || step === "staged") for (const file of f.files) {
      assert.equal(storeFence.acquireStoreFence(file, { ownerRole: "market", exclusive: false }).ok, false);
    }
  } });
  assert.equal(result.ok, true, JSON.stringify(result));
  assert(boundaries.includes("committed"));
  assert.deepEqual(f.business(), before);
  assert.equal(runState.readState(f.root), null);
  for (const file of f.files) assert.equal(db(file, c => c.prepare("SELECT count(*) AS n FROM _persistence_owners WHERE active=1").get().n), 0);
});

test("an interrupted multi-store swap rolls back all stores and is recoverable twice", async t => {
  const f = fixture(t), saved = await f.take();
  f.play();
  const before = f.business();
  const interrupted = await restore.restoreBackup(f.root, saved.path, { deps: f.deps, safetyBackup: false,
    simulateCrashAt: (step, info) => step === "swap" && info.path === MARKET });
  assert.equal(interrupted.crashed, true);
  assert.equal(runState.readState(f.root).storeFences.length, 3);
  const first = await restore.recoverInterruptedRun(f.root, { deps: f.deps });
  assert.equal(first.ok, true, JSON.stringify(first));
  assert.equal(first.action, "rolled-back");
  assert.deepEqual(f.business(), before);
  assert.equal((await restore.recoverInterruptedRun(f.root, { deps: f.deps })).action, "none");
  assert.deepEqual(f.business(), before);
});

async function undoFixture(t, keepExists) {
  const f = fixture(t);
  const oldStamp = { format: 1, luRelease: "1.0.0", bundle: 1, commit: "a".repeat(40), evejsVersion: "261108.1", worldDataLevel: 0 };
  const newStamp = { ...oldStamp, luRelease: "1.0.1", bundle: 2, commit: "b".repeat(40) };
  writeFile(f.root, "config/lu-version.json", JSON.stringify(oldStamp));
  writeFile(f.root, SETTINGS, '{"format":1,"secondBackupFolder":null,"operatorNote":"old"}\n');
  writeFile(f.root, "server/program.js", "module.exports='old program';\n");
  const savedBusiness = f.business(), saved = await f.take({ kind: "pre-update", pinned: true });
  const files = ["server/program.js", "config/lu-version.json"].map(rel => {
    const contents = fs.readFileSync(abs(f.root, rel));
    writeFile(saved.path, `program/${rel}`, contents);
    return { path: rel, size: contents.length, mode: 0o644, sha256: crypto.createHash("sha256").update(contents).digest("hex") };
  });
  writeFile(saved.path, "program.json", JSON.stringify({ format: 1, committed: true, from: oldStamp, to: newStamp,
    files, modules: [], created: [], packageRoot: f.root }));
  f.play();
  writeFile(f.root, "config/lu-version.json", JSON.stringify(newStamp));
  writeFile(f.root, "server/program.js", "module.exports='new program';\n");
  if (keepExists) writeFile(f.root, SETTINGS, '{"format":1,"secondBackupFolder":null,"operatorNote":"keep this exact text"}\n');
  else fs.rmSync(abs(f.root, SETTINGS));
  const keep = keepExists ? fs.readFileSync(abs(f.root, SETTINGS)) : null;
  const deps = { inventory: f.deps, backup, restore, state: runState };
  return { ...f, saved, savedBusiness, keep, oldStamp, updateDeps: deps };
}

for (const keepExists of [true, false]) test(`undo crash after data commit preserves its program continuation and operator setting ${keepExists ? "bytes" : "absence"}`, async t => {
  const f = await undoFixture(t, keepExists);
  const interrupted = await localUpdate.undoUpdate(f.root, { deps: f.updateDeps, yes: true,
    now: nextNow(), simulateCrashAt: step => step === "restore-committed" });
  assert.equal(interrupted.crashed, true, JSON.stringify(interrupted));
  const recorded = runState.readState(f.root);
  assert.equal(recorded.op, "restore");
  assert.equal(recorded.phase, "committed");
  assert.equal(recorded.afterRestore.op, "undo-update");
  assert.equal(recorded.afterRestore.operatorKeep[0].exists, keepExists);
  assert.deepEqual(f.business(), f.savedBusiness, "data is already old while the program still needs undo");
  assert.match(fs.readFileSync(abs(f.root, "server/program.js"), "utf8"), /new program/);
  const recovered = await recovery.recover(f.root, { deps: f.updateDeps, restoreDeps: f.deps });
  assert.equal(recovered.ok, true, JSON.stringify(recovered));
  assert.equal(runState.readState(f.root), null);
  assert.match(fs.readFileSync(abs(f.root, "server/program.js"), "utf8"), /old program/);
  assert.deepEqual(JSON.parse(fs.readFileSync(abs(f.root, "config/lu-version.json"))), f.oldStamp);
  assert.deepEqual(f.business(), f.savedBusiness);
  if (keepExists) assert.deepEqual(fs.readFileSync(abs(f.root, SETTINGS)), f.keep);
  else assert.equal(fs.existsSync(abs(f.root, SETTINGS)), false);
  assert.equal((await recovery.recover(f.root, { deps: f.updateDeps, restoreDeps: f.deps })).ok, true);
});
