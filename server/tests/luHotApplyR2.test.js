"use strict";

// Hot-apply round 2 (FINAL review 48c637e6, items R-A, R-B, R-C). Kept in its own file so the round-1 rows stay unedited.
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const { DatabaseSync } = require("node:sqlite");
const F = require("./helpers/luUpdateP5Fakes");
const { WORLD, MARKET, abs, writeFile, readText, tempDir, snapshot, makeInstall, fakeDeps, nextNow, sha } = F;
const update = require("../../tools/lu-update/update.js");
const gate = require("../../tools/lu-update/hotGate.js");

const GOOD = "server/src/services/fix/launchFix.js";
const GAS = "server/src/services/dungeon/dungeonRuntime.js";
const TREASURY = "server/src/space/npc/ambientTraffic/livingEconomyProcurement.js";
const CLEAN = "module.exports = { tick() { return 1; } };\n";

function installWith(t, files) {
  const root = makeInstall(t);
  for (const [rel, text] of Object.entries({ [GOOD]: "module.exports = 1;\n", ...files })) writeFile(root, rel, text);
  const listed = JSON.parse(readText(root, ".evejs-installed-files.json"));
  listed.files = [...new Set([...listed.files, GOOD, ...Object.keys(files)])].sort();
  writeFile(root, ".evejs-installed-files.json", JSON.stringify(listed, null, 2));
  return F.addStandardMarketCarry(root);
}
function hotPackage(t, root, { change = {}, remove = [] } = {}) {
  const pkg = tempDir(t, "lu-hot-package");
  const listed = JSON.parse(readText(root, ".evejs-installed-files.json")).files;
  for (const rel of listed) writeFile(pkg, rel, fs.readFileSync(abs(root, rel)));
  for (const rel of remove) fs.rmSync(abs(pkg, rel), { force: true });
  for (const [rel, text] of Object.entries({ [GOOD]: "module.exports = 2;\n", ...change })) writeFile(pkg, rel, text);
  const old = JSON.parse(readText(root, "config/lu-version.json"));
  writeFile(pkg, "config/lu-version.json", JSON.stringify({ ...old, luRelease: "261114.1", bundle: 23, commit: "b".repeat(40) }, null, 2));
  return pkg;
}
const hot = (root, pkg, deps, extra = {}) => update.hotApply(root, pkg, { yes: true, deps, now: nextNow(), ...extra });

// ---- R-A: content rule -----------------------------------------------------------------------------------------------

test("(R-A1) a changed file whose NEW text calls a migrator is refused with the reason named (gas site, treasury)", async t => {
  for (const [rel, text] of [[GAS, "function migrateGasSites(db) { return db; }\nmodule.exports = { migrateGasSites };\n"],
    [TREASURY, "const x = migrateTreasuries(state);\nmodule.exports = x;\n"]]) {
    const root = installWith(t, { [rel]: CLEAN }), pkg = hotPackage(t, root, { change: { [rel]: text } }), deps = fakeDeps();
    const start = snapshot(root);
    const result = await hot(root, pkg, deps);
    assert.equal(result.ok, false, rel);
    assert.equal(result.refusals[0].code, "HOT_NOT_ELIGIBLE", JSON.stringify(result.refusals));
    assert.ok(result.refusals[0].details.reasons.some(r => r.includes(rel) && /migrat|upgrade|convert/i.test(r)), JSON.stringify(result.refusals[0].details.reasons));
    assert.deepEqual(snapshot(root), start, "nothing changed");
  }
});

test("(R-A2) a changed file whose OLD text calls a migrator is refused too (the fix removes or rewires one)", async t => {
  for (const [rel, old, fresh] of [[GAS, "run(migrateGasSites(db));\n", CLEAN], [TREASURY, "upgradeLegacyFormat (a);\n", CLEAN], [GOOD, "convertLegacySavedWarp(x);\n", CLEAN]]) {
    const root = installWith(t, { [rel]: old }), pkg = hotPackage(t, root, { change: { [rel]: fresh } }), deps = fakeDeps();
    const result = await hot(root, pkg, deps);
    assert.equal(result.ok, false, rel);
    assert.equal(result.refusals[0].code, "HOT_NOT_ELIGIBLE");
    assert.ok(result.refusals[0].details.reasons.some(r => r.includes(rel)), JSON.stringify(result.refusals[0].details.reasons));
  }
});

test("(R-A2b) a REMOVED file whose installed text calls a migrator is refused HOT_NOT_ELIGIBLE, naming it", async t => {
  const root = installWith(t, { [GAS]: "run(migrateGasSites(db));\n" }), pkg = hotPackage(t, root, { remove: [GAS] }), deps = fakeDeps();
  const start = snapshot(root);
  const result = await hot(root, pkg, deps);
  assert.equal(result.ok, false);
  assert.equal(result.refusals[0].code, "HOT_NOT_ELIGIBLE", JSON.stringify(result.refusals));
  assert.ok(result.refusals[0].details.reasons.some(r => r.includes(GAS)), JSON.stringify(result.refusals[0].details.reasons));
  assert.deepEqual(snapshot(root), start, "nothing changed");
});

test("(R-A3) the same files with a clean old and new text stay hot-eligible; a doc that mentions migration is fine", async t => {
  const root = installWith(t, { [GAS]: CLEAN, [TREASURY]: CLEAN, "docs/note.md": "We upgrade (soon) and migrate (later).\n" });
  const pkg = hotPackage(t, root, { change: { [GAS]: "module.exports = { tick() { return 2; } };\n", [TREASURY]: "module.exports = { tick() { return 3; } };\n", "docs/note.md": "We upgrade (now) and migrate (never).\n" } });
  const result = await hot(root, pkg, fakeDeps());
  assert.equal(result.ok, true, JSON.stringify(result.refusals));
});

test("(R-A4) gate: the content rule works on the text alone, and an unchanged migrator file is not a reason", () => {
  assert.equal(gate.touchesMigrator("a(); migrateTreasuries (x)", ""), true);
  assert.equal(gate.touchesMigrator("", "this._upgradeBeltGenerationGeometry(a)"), true);
  assert.equal(gate.touchesMigrator("x", "convertLegacyMinerContractToVentureCrew(a)"), true);
  assert.equal(gate.touchesMigrator("const migrationsDir = 1;", "const upgraded = 2;"), false);
  assert.equal(gate.touchesMigrator(null, "plain"), false);
});

// ---- R-B: witnessed confirm --------------------------------------------------------------------------------------------

const pinnedOf = (deps, root, name) => deps.backup.listBackups(root).find(b => b.name === name).pinned;
// The new code's first start, as the real store leaves it: the world owner row's epoch goes up; a clean stop releases it.
function simulateStart(root, { epoch = 1, active = 0, expired = false } = {}) {
  const db = new DatabaseSync(abs(root, WORLD));
  try {
    db.prepare(`INSERT INTO _persistence_owners VALUES ('world', ?, 'game-1', ?, 0, ?, 'now', NULL)
      ON CONFLICT(owner_role) DO UPDATE SET epoch = excluded.epoch, instance_id = excluded.instance_id, active = excluded.active, lease_expires_at = excluded.lease_expires_at`)
      .run(epoch, active, active && !expired ? Date.now() + 600_000 : 0);
  } finally { db.close(); }
}

test("(R-B1) confirm-update with no start since the apply is refused HOT_NOT_STARTED and the pin stays", async t => {
  const root = installWith(t, {}), pkg = hotPackage(t, root), deps = fakeDeps();
  const result = await hot(root, pkg, deps);
  assert.equal(result.ok, true, JSON.stringify(result.refusals));
  const confirmed = await update.confirmUpdate(root, { deps });
  assert.equal(confirmed.ok, false);
  assert.equal(confirmed.refusals[0].code, "HOT_NOT_STARTED", JSON.stringify(confirmed.refusals));
  assert.equal(pinnedOf(deps, root, result.backup.name), true);
});

test("(R-B2) after a start (epoch up) and a clean stop, confirm-update releases the pin", async t => {
  const root = installWith(t, {}), pkg = hotPackage(t, root), deps = fakeDeps();
  const result = await hot(root, pkg, deps);
  simulateStart(root, { epoch: 1, active: 0 });
  const confirmed = await update.confirmUpdate(root, { deps });
  assert.equal(confirmed.ok, true, JSON.stringify(confirmed.refusals));
  assert.equal(pinnedOf(deps, root, result.backup.name), false);
});

test("(R-B3) a start whose owner is still active (not stopped) is refused, then accepted once released", async t => {
  const root = installWith(t, {}), pkg = hotPackage(t, root), deps = fakeDeps();
  const result = await hot(root, pkg, deps);
  simulateStart(root, { epoch: 1, active: 1 });
  const refused = await update.confirmUpdate(root, { deps });
  assert.equal(refused.ok, false);
  assert.equal(refused.refusals[0].code, "HOT_NOT_STARTED", JSON.stringify(refused.refusals));
  assert.equal(pinnedOf(deps, root, result.backup.name), true);
  simulateStart(root, { epoch: 1, active: 0 });
  assert.equal((await update.confirmUpdate(root, { deps })).ok, true);
});

test("(R-B3b) a start that crashed (active=1, lease expired) is NOT a clean stop: refused, pin kept", async t => {
  const root = installWith(t, {}), pkg = hotPackage(t, root), deps = fakeDeps();
  const result = await hot(root, pkg, deps);
  simulateStart(root, { epoch: 1, active: 1, expired: true });
  const refused = await update.confirmUpdate(root, { deps });
  assert.equal(refused.ok, false);
  assert.equal(refused.refusals[0].code, "HOT_NOT_STARTED", JSON.stringify(refused.refusals));
  assert.equal(pinnedOf(deps, root, result.backup.name), true);
});

test("(R-B4) the epoch is compared with the one recorded AT apply: an old owner row does not count as a start", async t => {
  const root = installWith(t, {}), pkg = hotPackage(t, root), deps = fakeDeps();
  simulateStart(root, { epoch: 5, active: 0 }); // an earlier session
  const result = await hot(root, pkg, deps);
  assert.equal(result.ok, true, JSON.stringify(result.refusals));
  const refused = await update.confirmUpdate(root, { deps });
  assert.equal(refused.refusals[0].code, "HOT_NOT_STARTED", JSON.stringify(refused.refusals));
  simulateStart(root, { epoch: 6, active: 0 });
  const ok = await update.confirmUpdate(root, { deps });
  assert.equal(ok.ok, true, JSON.stringify(ok.refusals));
});

// ---- R-C: real-path rows (no fake inventory, backup, verify, restore or state) ----------------------------------------------
// Real tools/lu-update/{inventory,backup,restore,state}.js on the P5 install fixture. Only the "is a server running"
// probe stays stubbed (it would look at the machine's real ports) and the world-level reader is the fixture's.

const { spawnSync } = require("node:child_process");
const path = require("node:path");
const realInventory = require("../../tools/lu-update/inventory.js");
const realBackup = require("../../tools/lu-update/backup.js");
const realRestore = require("../../tools/lu-update/restore.js");
const realState = require("../../tools/lu-update/state.js");

function realDeps() {
  const base = fakeDeps();
  return { ...base,
    inventory: { ...realInventory, detectInstallShape: base.inventory.detectInstallShape, checkDiskSpace: base.inventory.checkDiskSpace,
      checkServersStopped: async () => ({ ok: true, ports: [], leases: [], worldChecked: true, refusals: [] }) },
    backup: realBackup, restore: realRestore, state: realState };
}
const dataFiles = root => realInventory.buildInventory(root, {}).entries.filter(e => e.type === "file" && e.copyMethod !== "skip-sidecar").map(e => e.path).sort();
const sidecarsOf = root => [WORLD, MARKET].flatMap(rel => ["-wal", "-shm", "-journal"].map(s => abs(root, rel) + s)).filter(f => fs.existsSync(f));

test("(R-C1) real inventory + real verifyBackup: the hot backup is complete, pinned, listed, and every sha matches", async t => {
  const root = installWith(t, {}), pkg = hotPackage(t, root), deps = realDeps();
  const files = dataFiles(root);
  assert.ok(files.includes(WORLD) && files.includes(MARKET), "the real inventory sees the world and the market");
  const result = await hot(root, pkg, deps);
  assert.equal(result.ok, true, JSON.stringify(result.refusals));
  const listed = realBackup.listBackups(root).find(b => b.name === result.backup.name);
  assert.ok(listed && listed.pinned === true, "pinned in the real listing");
  const verified = await realBackup.verifyBackup(result.backup.path);
  assert.equal(verified.ok, true, JSON.stringify(verified.problems));
  assert.deepEqual(result.backup.manifest.entries.filter(e => e.type === "file").map(e => e.path).sort(), files, "every data file is in the manifest");
  for (const e of result.backup.manifest.entries.filter(x => x.type === "file")) assert.equal(sha(abs(path.join(result.backup.path, "data"), e.path)), e.sha256, e.path);
});

test("(R-C2) a hot backup that does not verify stops the hot-apply before any program file is touched (the real verify bites)", async t => {
  const root = installWith(t, {}), pkg = hotPackage(t, root), deps = realDeps();
  const real = require("../../tools/lu-update/hotBackup.js");
  deps.hotBackup = { async createHotBackup(r, o) {
    const made = await real.createHotBackup(r, o);
    if (made.ok) fs.appendFileSync(abs(path.join(made.backup.path, "data"), WORLD), "bit rot");
    return made;
  } };
  const start = snapshot(root);
  const result = await hot(root, pkg, deps);
  assert.equal(result.ok, false);
  assert.match(JSON.stringify(result.refusals), /does not verify/);
  assert.equal(readText(root, GOOD), "module.exports = 1;\n", "the program file was never replaced");
  assert.deepEqual(snapshot(root), start);
});

test("(R-C3) real undo after a first start that leaves a non-empty -wal: world and market bytes are back, no sidecar, no data file lost", async t => {
  const root = installWith(t, {}), pkg = hotPackage(t, root), deps = realDeps();
  const start = snapshot(root), before = [WORLD, MARKET].map(rel => sha(abs(root, rel))), filesBefore = dataFiles(root);
  const result = await hot(root, pkg, deps);
  assert.equal(result.ok, true, JSON.stringify(result.refusals));
  // The new code's first start writes the world and is killed before it can checkpoint: a REAL non-empty -wal.
  const crash = spawnSync(process.execPath, ["-e", `
    const { DatabaseSync } = require("node:sqlite");
    const db = new DatabaseSync(process.argv[1]);
    db.exec("PRAGMA journal_mode = WAL; PRAGMA wal_autocheckpoint = 0; CREATE TABLE first_boot (x); INSERT INTO first_boot VALUES (1)");
    process.kill(process.pid, "SIGKILL");`, abs(root, WORLD)]);
  assert.equal(crash.signal, "SIGKILL");
  assert.ok(fs.existsSync(abs(root, WORLD) + "-wal") && fs.statSync(abs(root, WORLD) + "-wal").size > 0, "precondition: a non-empty -wal is left behind");
  const undone = await update.undoUpdate(root, { yes: true, deps, now: nextNow() });
  assert.equal(undone.ok, true, JSON.stringify(undone.refusals));
  assert.deepEqual([WORLD, MARKET].map(rel => sha(abs(root, rel))), before, "world and market bytes equal the pre-apply bytes");
  assert.deepEqual(sidecarsOf(root), [], "no -wal/-shm/-journal left");
  // The world-level check's read-only open of the STAGED copy used to leave inert
  // ".lu-restore-<id>-<key>-new-wal/-shm" files beside the world (FINAL-fw-P4 r2 follow-up):
  // piece C removes them, so the exemption is gone.
  const orphans = dataFiles(root).filter(f => /\/\.lu-restore-[a-z0-9]+-[a-f0-9]{24}-[a-f0-9]{24}-new-(wal|shm)$/.test(f));
  assert.deepEqual(orphans, [], "no staged-copy sidecar orphan (fw5 piece C cleanup)");
  assert.deepEqual(dataFiles(root), filesBefore, "no data file lost or added");
  assert.equal(readText(root, GOOD), "module.exports = 1;\n");
  assert.deepEqual(snapshot(root), start);
});
