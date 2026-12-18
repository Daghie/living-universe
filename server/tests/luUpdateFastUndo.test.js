"use strict";

// fw5 piece C: fast undo / recover (design sec 3 row C, 15 Dec 2026).
//
// Rows:
//   C1  undo after a start that left a non-empty -wal restores the byte backup's main AND -wal
//       pair, with no stale sidecar of the played session (mutant: keep the old -wal/-shm).
//   C2  the safety backup is verified before any restore write; a damaged one refuses with
//       nothing changed (mutant: skip the verify).
//   C3  undo of a FULL-path (VACUUM INTO) pre-update backup is unchanged (regression), and a
//       store that still holds pages keeps the full safety backup (mutant: always byte).
//   C4  a run cut off mid-restore of a byte backup is finished or reverted by recover, byte
//       equal, with no staged sidecar left (mutant: staged sidecars not cleaned).
//   C5  `undo-update --backup <name>` accepts an auto-confirmed fast backup while it is the
//       newest and no later update ran, and refuses after a later update (mutant: no window
//       check).
//   C6  the world-level check's read-only open of the staged copy leaves no orphan
//       .lu-restore-* sidecar (FINAL-fw-P4 r2 follow-up; mutant: cleanup removed).
//
// Every byte backup here is built in the fast class's manifest shape (the fw5 shared interface:
// byte-copy entries, sidecars, sourceStat, fast: true) by byteBackupOf(), which stands in for
// piece A's snapshot until A lands. Real tools/lu-update modules throughout; only the shape,
// server and disk probes stay stubbed (the pattern of luHotApplyR2's R-C rows).

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const F = require("./helpers/luUpdateP5Fakes");
const { usePorts, WORLD, MARKET, abs, writeFile, readText, tempDir, snapshot, makeInstall, fakeDeps, nextNow, sha } = F;
const update = require("../../tools/lu-update/update.js");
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

const luRestoreFiles = root => {
  const found = [];
  const walk = dir => {
    for (const name of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, name.name);
      if (name.isDirectory()) walk(full);
      else if (name.name.startsWith(".lu-restore-")) found.push(full);
    }
  };
  walk(root);
  return found;
};

// A writer killed mid-transaction leaves a real non-empty -wal (and -shm) behind, as a crashed
// first start does (the R-C3 pattern).
function killWriter(file, sql) {
  const r = require("node:child_process").spawnSync(process.execPath, ["-e",
    `const { DatabaseSync } = require("node:sqlite");
     const db = new DatabaseSync(process.argv[1]);
     db.exec("PRAGMA journal_mode = WAL; PRAGMA wal_autocheckpoint = 0; " + process.argv[2]);
     process.kill(process.pid, "SIGKILL");`, file, sql]);
  if (r.signal !== "SIGKILL") throw new Error(`the killed writer did not die as expected: status ${r.status} ${r.stderr}`);
}

function statRecord(st) {
  return { ino: Number(st.ino), size: st.size, mtimeNs: st.mtimeNs, ctimeNs: st.ctimeNs };
}

/**
 * A fast-class pre-update backup (fw5 shared interface), built from the install's current
 * files the way piece A's snapshot will: byte copies of every inventory entry, SQLite mains
 * WITH their -wal pair when one is present, entry sourceStat, manifest fast: true, plus the
 * committed program receipt undo-update needs. opts.program lists files to save as the update's
 * old program files; opts.receipt patches the receipt (confirmed, undone, createdAt ...).
 */
function byteBackupOf(root, { now, program = ["server/src/a.js"], receipt = {} } = {}) {
  const date = now instanceof Date ? now : nextNow();
  const dir = path.join(realBackup.defaultBackupRoot(root), `${date.toISOString().replace(/[-:]/g, "").replace("T", "_").slice(0, 15)}-pre-update`);
  if (fs.existsSync(dir)) throw new Error(`backup folder already exists: ${dir}`);
  fs.mkdirSync(path.join(dir, "data"), { recursive: true });
  const inventory = realInventory.buildInventory(root, {});
  const entries = [];
  for (const entry of inventory.entries) {
    if (entry.type === "link") {
      entries.push({ path: entry.path, type: "link", linkTarget: entry.linkTarget, size: entry.size, category: entry.category });
      continue;
    }
    if (entry.copyMethod === "skip-sidecar") continue;
    const source = realBackup.toAbs(root, entry.path);
    const before = fs.statSync(source);
    const copy = realBackup.toAbs(path.join(dir, "data"), entry.path);
    fs.mkdirSync(path.dirname(copy), { recursive: true });
    fs.copyFileSync(source, copy);
    const record = {
      path: entry.path, type: "file", linkTarget: null, category: entry.category,
      copyMethod: entry.copyMethod === "vacuum-into" ? "byte-copy" : entry.copyMethod,
      mode: before.mode & 0o777, size: before.size, sha256: sha(copy), sourceStat: statRecord(before),
    };
    if (entry.sqlite === "main") {
      const sidecars = [];
      const wal = `${source}-wal`;
      if (fs.existsSync(wal) && fs.statSync(wal).size > 0) {
        fs.copyFileSync(wal, `${copy}-wal`);
        sidecars.push({ suffix: "-wal", size: fs.statSync(`${copy}-wal`).size, sha256: sha(`${copy}-wal`) });
      }
      record.sidecars = sidecars;
    }
    entries.push(record);
  }
  const facts = realBackup.installFacts(root);
  const files = entries.filter(e => e.type === "file");
  const manifest = {
    format: realBackup.MANIFEST_FORMAT, tool: { name: realBackup.TOOL_NAME, version: realBackup.TOOL_VERSION },
    name: path.basename(dir), createdAt: date.toISOString(), kind: "pre-update",
    label: "fast pre-update", pinned: true, withLogs: false, fast: true,
    os: { platform: process.platform, arch: process.arch, node: process.version },
    installRoot: root, installShape: null,
    luStamp: facts.luStamp, evejsVersion: facts.evejsVersion, configSchemaVersion: facts.configSchemaVersion,
    worldDataLevel: 0, worldDataLevelSource: "no-world", stampWorldDataLevel: facts.stampWorldDataLevel,
    worldDatabase: inventory.worldDatabase || null, marketDatabase: inventory.marketDatabase || null,
    referenceData: { fingerprint: null, tables: 0, entries: [] },
    entries, excluded: [],
    totals: { files: files.length, links: entries.length - files.length, bytes: files.reduce((sum, e) => sum + e.size, 0) },
    warnings: [],
  };
  realBackup.writeJsonAtomic(path.join(dir, realBackup.MANIFEST_FILE), manifest);
  const savedFiles = program.map(rel => {
    const src = abs(root, rel);
    const st = fs.statSync(src);
    const to = abs(path.join(dir, "program"), rel);
    fs.mkdirSync(path.dirname(to), { recursive: true });
    fs.copyFileSync(src, to);
    return { path: rel, size: st.size, mode: st.mode & 0o777, sha256: sha(to) };
  });
  fs.writeFileSync(path.join(dir, "program.json"), `${JSON.stringify({
    format: 1, createdAt: date.toISOString(),
    committed: true, committedAt: date.toISOString(),
    from: { luRelease: "261110.1", evejsVersion: "261108.1" },
    to: { luRelease: "261115.9", evejsVersion: "261108.1" },
    files: savedFiles, created: [], modules: [], ...receipt,
  }, null, 2)}\n`);
  return { name: path.basename(dir), path: dir, manifest };
}

// What undo-update must put back: the "update" changed the program file and the world/market
// were played after it.
function playAfterUpdate(root) {
  writeFile(root, "server/src/a.js", "module.exports = \"a2\"; // updated\n");
  const { DatabaseSync } = require("node:sqlite");
  const world = new DatabaseSync(abs(root, WORLD));
  world.prepare("INSERT INTO characters VALUES ('140000009', '{}')").run();
  world.close();
  const market = new DatabaseSync(abs(root, MARKET));
  market.prepare("UPDATE orders SET price = 99 WHERE id = 1").run();
  market.close();
}

test("C1: undo after a start that left a non-empty -wal restores the main and the backup's -wal pair, no stale sidecar", async (t) => {
  const root = makeInstall(t);
  const deps = realDeps();
  // The pre-update world was stopped with pages still in its -wal (the owner world's 64 MiB wal
  // case): the fast snapshot carries the pair, so undo must put BOTH back.
  killWriter(abs(root, WORLD), "CREATE TABLE pre_wal (x); INSERT INTO pre_wal VALUES (1)");
  const backup = byteBackupOf(root);
  const worldEntry = backup.manifest.entries.find(e => e.path === WORLD);
  assert.deepEqual(worldEntry.sidecars.map(s => s.suffix), ["-wal"], "the snapshot carries the -wal pair");
  const played = () => playAfterUpdate(root);
  played();
  // The new code's first start crashes: it wrote the world again and was killed before a
  // checkpoint, leaving its own non-empty -wal and -shm next to the main.
  killWriter(abs(root, WORLD), "CREATE TABLE red_start (x); INSERT INTO red_start VALUES (1)");
  assert.ok(fs.statSync(abs(root, WORLD) + "-wal").size > 0, "precondition: the played session left a non-empty -wal");
  assert.ok(fs.existsSync(abs(root, WORLD) + "-shm"), "precondition: and a -shm");

  const undone = await update.undoUpdate(root, { yes: true, deps, now: nextNow() });
  assert.equal(undone.ok, true, JSON.stringify(undone.refusals));
  assert.equal(sha(abs(root, WORLD)), worldEntry.sha256, "the world main is byte-equal to the snapshot");
  assert.equal(sha(abs(root, WORLD) + "-wal"), worldEntry.sidecars[0].sha256, "the restored -wal is the snapshot's pair, not the played session's");
  const marketEntry = backup.manifest.entries.find(e => e.path === MARKET);
  assert.equal(sha(abs(root, MARKET)), marketEntry.sha256, "the market is byte-equal to the snapshot");
  assert.equal(fs.existsSync(abs(root, WORLD) + "-shm"), false, "no stale -shm of the played session");
  assert.equal(fs.existsSync(abs(root, WORLD) + "-journal"), false, "no stale -journal");
  assert.equal(readText(root, "server/src/a.js"), "module.exports = \"a1\";\n", "the program file is back");
  assert.deepEqual(luRestoreFiles(root), [], "no .lu-restore staging file left");
  assert.equal(deps.state.readState(root), null);
});

test("C2: a safety byte snapshot that does not verify stops the undo before any restore write", async (t) => {
  const root = makeInstall(t);
  const deps = realDeps();
  const backup = byteBackupOf(root);
  playAfterUpdate(root);
  const before = snapshot(root);
  let corrupted = false;
  const undone = await update.undoUpdate(root, {
    yes: true, deps, now: nextNow(),
    onStep: (step, info) => {
      if (step !== "safety-byte" || corrupted || !info.path) return;
      corrupted = true;
      fs.appendFileSync(path.join(info.path, "data", ...WORLD.split("/")), "bit rot");
    },
  });
  assert.equal(corrupted, true, "precondition: the safety snapshot was corrupted after it was taken");
  assert.equal(undone.ok, false, JSON.stringify(undone.refusals));
  assert.equal(undone.refusals[0].code, "SAFETY_BACKUP_FAILED");
  assert.equal(undone.refusals[0].nothingChanged, true);
  assert.match(undone.refusals[0].message, /does not verify/);
  assert.deepEqual(snapshot(root), before, "nothing was changed");
  assert.equal(deps.state.readState(root), null);
});

test("C3: undo of a FULL-path (VACUUM INTO) pre-update backup is unchanged, and the safety snapshot is byte only when every store is clean", async (t) => {
  const root = makeInstall(t);
  await usePorts(root);
  const stand = fakeDeps();
  const deps = { runNpmCi: stand.runNpmCi, runNode: stand.runNode, checkWriterBaseline: stand.checkWriterBaseline, checkWorldWriterBaseline: stand.checkWorldWriterBaseline };
  const start = snapshot(root);
  const done = await update.updateInstall(root, F.makePackage(t, { deps: { x: "2.0.0" } }), { yes: true, deps, now: nextNow() });
  assert.equal(done.ok, true, JSON.stringify(done.refusals));
  const chosen = done.backup;
  assert.equal(chosen.manifest.entries.find(e => e.path === WORLD).copyMethod, "vacuum-into", "precondition: the pre-update backup is the full path's");
  playAfterUpdate(root);

  const steps = [];
  const undone = await update.undoUpdate(root, { yes: true, deps, now: nextNow(), onStep: (step) => steps.push(step) });
  assert.equal(undone.ok, true, JSON.stringify(undone.refusals));
  assert.deepEqual(steps, ["safety-byte", "safety-verified"], "clean stores: the safety backup is the fast byte snapshot");
  const safety = undone.safetyBackup;
  assert.equal(safety.manifest.kind, "pre-restore");
  assert.ok(safety.manifest.entries.some(e => e.path === WORLD && e.copyMethod === "byte-copy" && !e.sqlite), "a byte snapshot, not a VACUUM rewrite");
  assert.equal(readText(root, "server/src/a.js"), "module.exports = \"a1\";\n");
  const after = snapshot(root);
  delete after["_backup"];
  delete start["_backup"];
  assert.deepEqual(after, start, "program, data and modules equal the start");

  // A store that still holds committed pages in its -wal keeps the full VACUUM safety backup.
  const root2 = makeInstall(t);
  await usePorts(root2);
  const deps2 = realDeps();
  const backup2 = byteBackupOf(root2);
  playAfterUpdate(root2);
  killWriter(abs(root2, WORLD), "CREATE TABLE pending (x); INSERT INTO pending VALUES (1)");
  const steps2 = [];
  const undone2 = await update.undoUpdate(root2, { yes: true, deps: deps2, now: nextNow(), onStep: (step) => steps2.push(step) });
  assert.equal(undone2.ok, true, JSON.stringify(undone2.refusals));
  assert.deepEqual(steps2, ["safety-full", "safety-verified"], "not clean: the safety backup stays the full one");
  assert.equal(undone2.safetyBackup.manifest.entries.find(e => e.path === WORLD).copyMethod, "vacuum-into");
  const safetyCopy = path.join(undone2.safetyBackup.path, "data", ...WORLD.split("/"));
  const { DatabaseSync } = require("node:sqlite");
  const db = new DatabaseSync(safetyCopy, { readOnly: true });
  assert.equal(db.prepare("SELECT count(*) AS n FROM pending").get().n, 1, "the full safety copy holds the -wal's committed pages");
  db.close();
  assert.equal(sha(abs(root2, WORLD)), backup2.manifest.entries.find(e => e.path === WORLD).sha256, "the world is byte-equal to the snapshot");
});

test("C4: a run cut off while restoring a byte backup is finished or reverted by recover, byte equal, no staged sidecar left", async (t) => {
  for (const at of ["staged", "swap-world", "committed"]) {
    const root = makeInstall(t);
    const deps = realDeps();
    killWriter(abs(root, WORLD), "CREATE TABLE pre_wal (x); INSERT INTO pre_wal VALUES (1)");
    const withPair = byteBackupOf(root); // the snapshot carries the -wal pair
    playAfterUpdate(root); // a clean close, so the played session has no -wal of its own
    // The live files keep the run's fencing bookkeeping when nothing was swapped, so the
    // un-swapped cases compare played data rows (the snapshot helper's rule), not raw bytes.
    const playedRows = {
      [WORLD]: F.dbRows(abs(root, WORLD)),
      [MARKET]: F.dbRows(abs(root, MARKET)),
    };
    const undone = await update.undoUpdate(root, {
      yes: true, deps, now: nextNow(),
      simulateCrashAt: (step, info) => {
        if (step === "restore-swap") return at === "swap-world" && info.path === WORLD;
        return step === `restore-${at}`;
      },
    });
    assert.equal(undone.ok, false, at);
    assert.equal(undone.crashed, true, `${at}: ${JSON.stringify(undone.refusals)}`);

    const recovered = await update.recover(root, { deps, restoreDeps: deps.inventory });
    assert.equal(recovered.ok, true, `${at}: ${JSON.stringify(recovered.refusals)}`);
    assert.equal(recovered.action, at === "staged" ? "cleaned-up" : at === "swap-world" ? "rolled-back" : "finished");
    assert.equal(deps.state.readState(root), null, at);
    assert.deepEqual(luRestoreFiles(root), [], `${at}: no .lu-restore staging or sidecar file left`);
    const worldEntry = withPair.manifest.entries.find(e => e.path === WORLD);
    if (recovered.action === "finished") {
      assert.equal(sha(abs(root, WORLD)), worldEntry.sha256, `${at}: the world equals the backup`);
      assert.equal(sha(abs(root, WORLD) + "-wal"), worldEntry.sidecars[0].sha256, `${at}: the -wal equals the backup's pair`);
      assert.equal(readText(root, "server/src/a.js"), "module.exports = \"a1\";\n", `${at}: recover finished the program undo too`);
    } else {
      assert.deepEqual(F.dbRows(abs(root, WORLD)), playedRows[WORLD], `${at}: the world equals the played state`);
      assert.deepEqual(F.dbRows(abs(root, MARKET)), playedRows[MARKET], `${at}: the market equals the played state`);
      // A fenced run's own bookkeeping can leave a live -wal/-shm (lease rows, by design); what
      // must NOT be there is the backup's -wal pair from the half-swapped item.
      const walFile = abs(root, WORLD) + "-wal";
      if (fs.existsSync(walFile)) {
        assert.notEqual(sha(walFile), worldEntry.sidecars[0].sha256, `${at}: the half-swapped backup -wal was not left in place`);
      }
      assert.equal(fs.existsSync(abs(root, WORLD) + "-journal"), false, `${at}: no -journal left`);
      assert.equal(readText(root, "server/src/a.js"), "module.exports = \"a2\"; // updated\n", `${at}: the program files were never touched`);
    }
  }
});

test("C5: undo-update --backup accepts the newest auto-confirmed fast backup and refuses once a later update ran", async (t) => {
  const root = makeInstall(t);
  const deps = realDeps();
  const confirmed = () => ({ confirmed: true, confirmedAt: new Date().toISOString(), confirmationCleanupPending: false });
  // An auto-confirmed fast update (the watcher's confirm-update --auto wrote the receipt).
  const first = byteBackupOf(root, { receipt: confirmed() });
  playAfterUpdate(root);
  // A later update ran and was auto-confirmed too: its own committed pre-update backup is newer.
  const later = byteBackupOf(root, { receipt: confirmed() });
  // Play past it again, so the named undo of `later` has something observable to rewind.
  writeFile(root, "server/src/a.js", "module.exports = \"a3\"; // played twice\n");

  const before = snapshot(root);
  const refused = await update.undoUpdate(root, { yes: true, deps, now: nextNow(), backup: first.name });
  assert.equal(refused.ok, false, JSON.stringify(refused.refusals));
  assert.equal(refused.refusals[0].code, "UNDO_WINDOW_CLOSED");
  assert.equal(refused.refusals[0].nothingChanged, true);
  assert.match(refused.refusals[0].message, new RegExp(first.name));
  assert.match(refused.refusals[0].message, /later update ran/);
  assert.deepEqual(snapshot(root), before, "nothing changed");
  assert.equal(deps.state.readState(root), null);

  // The window is open for the newest name, even though that update was auto-confirmed.
  const undoNewest = await update.undoUpdate(root, { yes: true, deps, now: nextNow(), backup: later.name });
  assert.equal(undoNewest.ok, true, JSON.stringify(undoNewest.refusals));
  assert.equal(undoNewest.restored, later.name);
  assert.equal(readText(root, "server/src/a.js"), "module.exports = \"a2\"; // updated\n", "back to the newest rollback point");

  // An unknown name is still NOTHING_TO_UNDO, not a window refusal.
  const unknown = await update.undoUpdate(root, { yes: true, deps, now: nextNow(), backup: "1999-01-01_000000-pre-update" });
  assert.equal(unknown.refusals[0].code, "NOTHING_TO_UNDO");
});

test("C6: the level check's read-only open of the staged copy leaves no orphan .lu-restore sidecar", async (t) => {
  const root = makeInstall(t);
  const deps = realDeps();
  const backup = byteBackupOf(root);
  playAfterUpdate(root);

  const undone = await update.undoUpdate(root, { yes: true, deps, now: nextNow() });
  assert.equal(undone.ok, true, JSON.stringify(undone.refusals));
  assert.deepEqual(luRestoreFiles(root), [], "no .lu-restore-* file survives the restore (fw-P4 r2 follow-up)");
  const worldEntry = backup.manifest.entries.find(e => e.path === WORLD);
  assert.equal(sha(abs(root, WORLD)), worldEntry.sha256);
});

test("C7 (fw5 R3): undo and recover remove the pre-built market build the update created, and only then", async (t) => {
  // The undo path: the record rides the backup's program receipt; G's remover is injected
  // through deps here (call arguments); the real prebuiltMarket.js undo runs in luFastUpdateJoin J1.
  const root = makeInstall(t);
  const deps = realDeps();
  const record = {
    digest: "cafe1234", dir: path.join(root, ".evejs-linux-runtime", "market-builds", "cafe1234"),
    created: true, oldBinary: "externalservices/market-server/market-server", oldReceipt: "receipt.json",
  };
  fs.mkdirSync(record.dir, { recursive: true });
  const backup = byteBackupOf(root, { receipt: { prebuiltMarket: record } });
  playAfterUpdate(root);
  const calls = [];
  deps.prebuiltMarket = { undoPrebuiltMarket(r, rec) { calls.push({ root: path.resolve(r), record: rec }); } };
  const undone = await update.undoUpdate(root, { yes: true, deps, now: nextNow() });
  assert.equal(undone.ok, true, JSON.stringify(undone.refusals));
  assert.deepEqual(calls, [{ root: path.resolve(root), record }], "undo removed the pre-built market build once, with the receipt's record");
  assert.equal(readText(root, "server/src/a.js"), "module.exports = \"a1\";\n");

  // The recover path: a crash after the data restore leaves the record in the durable
  // continuation; recover finishes the program undo and the build removal.
  const root2 = makeInstall(t);
  const deps2 = realDeps();
  const record2 = {
    digest: "face5678", dir: path.join(root2, ".evejs-linux-runtime", "market-builds", "face5678"),
    created: true, oldBinary: "externalservices/market-server/market-server", oldReceipt: "receipt.json",
  };
  fs.mkdirSync(record2.dir, { recursive: true });
  byteBackupOf(root2, { receipt: { prebuiltMarket: record2 } });
  playAfterUpdate(root2);
  const calls2 = [];
  deps2.prebuiltMarket = { undoPrebuiltMarket(r, rec) { calls2.push(rec); } };
  const crashed = await update.undoUpdate(root2, { yes: true, deps: deps2, now: nextNow(), simulateCrashAt: (step) => step === "restored-data" });
  assert.equal(crashed.crashed, true, JSON.stringify(crashed.refusals));
  const recovered = await update.recover(root2, { deps: deps2 });
  assert.equal(recovered.ok, true, JSON.stringify(recovered.refusals));
  assert.deepEqual(calls2, [record2], "recover finished the pre-built market removal");
  assert.equal(deps2.state.readState(root2), null);

  // No record in the receipt, no removal.
  const root3 = makeInstall(t);
  const deps3 = realDeps();
  byteBackupOf(root3);
  playAfterUpdate(root3);
  const calls3 = [];
  deps3.prebuiltMarket = { undoPrebuiltMarket() { calls3.push("called"); } };
  const undone3 = await update.undoUpdate(root3, { yes: true, deps: deps3, now: nextNow() });
  assert.equal(undone3.ok, true, JSON.stringify(undone3.refusals));
  assert.deepEqual(calls3, [], "no record, no removal");
});

// ---- fix round 1 (final review 428ed10f): rows C8-C12 ----

function tableCount(file, table) {
  const { DatabaseSync } = require("node:sqlite");
  const db = new DatabaseSync(file, { readOnly: true });
  try { return db.prepare(`SELECT count(*) AS n FROM ${table}`).get().n; }
  catch (error) { return `error: ${error.message}`; }
  finally { db.close(); }
}

// Runs fn with fs.promises.copyFile wrapped: after the real copy of the world store, afterCopy()
// runs (the source "moves" while it is being copied).
async function withCopyHook(worldAbs, afterCopy, fn) {
  const real = fs.promises.copyFile;
  fs.promises.copyFile = async (src, dst, ...rest) => {
    const out = await real.call(fs.promises, src, dst, ...rest);
    if (path.resolve(src) === path.resolve(worldAbs)) afterCopy();
    return out;
  };
  try { return await fn(); } finally { fs.promises.copyFile = real; }
}

test("C8: a store whose bytes move during the safety snapshot copy (same size, new mtime) is never certified", async (t) => {
  const root = makeInstall(t);
  const deps = realDeps();
  byteBackupOf(root);
  playAfterUpdate(root);
  const world = abs(root, WORLD);
  const undone = await withCopyHook(world, () => {
    const later = new Date(Date.now() + 5000);
    fs.utimesSync(world, later, later); // same size, different mtime/ctime
  }, () => update.undoUpdate(root, { yes: true, deps, now: nextNow() }));
  assert.equal(undone.ok, false, "the undo must refuse");
  assert.equal(undone.refusals[0].code, "BACKUP_FAILED");
  assert.match(undone.refusals[0].message, /changed while it was copied/);
  assert.equal(readText(root, "server/src/a.js"), "module.exports = \"a2\"; // updated\n", "nothing was restored");
  assert.equal(deps.state.readState(root), null);
});

test("C8b: a -wal that appears while the safety snapshot is copied refuses the byte snapshot", async (t) => {
  const root = makeInstall(t);
  const deps = realDeps();
  byteBackupOf(root);
  playAfterUpdate(root);
  const world = abs(root, WORLD);
  const undone = await withCopyHook(world, () => {
    fs.writeFileSync(`${world}-wal`, Buffer.alloc(4096, 7)); // a writer woke up mid-copy
  }, () => update.undoUpdate(root, { yes: true, deps, now: nextNow() }));
  assert.equal(undone.ok, false, "the undo must refuse");
  assert.equal(undone.refusals[0].code, "BACKUP_FAILED");
  assert.match(undone.refusals[0].message, /did not stay closed|holds? data|-wal/);
  assert.equal(readText(root, "server/src/a.js"), "module.exports = \"a2\"; // updated\n", "nothing was restored");
});

test("C9: after a later update was undone, undo-update --backup <the now-newest point> is accepted", async (t) => {
  const root = makeInstall(t);
  const deps = realDeps();
  const confirmed = { confirmed: true, confirmedAt: new Date().toISOString(), confirmationCleanupPending: false };
  const first = byteBackupOf(root, { receipt: confirmed });
  playAfterUpdate(root);
  const later = byteBackupOf(root);
  writeFile(root, "server/src/a.js", "module.exports = \"a3\"; // second update\n");
  const undoLater = await update.undoUpdate(root, { yes: true, deps, now: nextNow() });
  assert.equal(undoLater.ok, true, JSON.stringify(undoLater.refusals));
  assert.equal(undoLater.restored, later.name, "precondition: the unnamed undo took the later update back");
  const named = await update.undoUpdate(root, { yes: true, deps, now: nextNow(), backup: first.name });
  assert.equal(named.ok, true, `named undo of the newest effective rollback point: ${JSON.stringify(named.refusals)}`);
});

test("C10: rolling back a run cut off before a store was swapped keeps that store's own live -wal", async (t) => {
  const root = makeInstall(t);
  const deps = realDeps();
  killWriter(abs(root, MARKET), "CREATE TABLE pre_wal_m (x); INSERT INTO pre_wal_m VALUES (1)");
  const backup = byteBackupOf(root);
  assert.deepEqual(backup.manifest.entries.find(e => e.path === MARKET).sidecars.map(s => s.suffix), ["-wal"], "precondition: market pair in the backup");
  playAfterUpdate(root);
  let crashedAfter = null;
  const undone = await update.undoUpdate(root, { yes: true, deps, now: nextNow(),
    simulateCrashAt: (step, info) => {
      if (step === "restore-swap" && crashedAfter === null) { crashedAfter = info.path; return true; }
      return false;
    } });
  assert.equal(undone.crashed, true, JSON.stringify(undone.refusals));
  assert.notEqual(crashedAfter, MARKET, `precondition: the market was not the swapped item (${crashedAfter})`);
  killWriter(abs(root, MARKET), "CREATE TABLE live_wal (x); INSERT INTO live_wal VALUES (7)");
  assert.ok(fs.statSync(abs(root, MARKET) + "-wal").size > 0, "precondition: live market -wal");
  const recovered = await update.recover(root, { deps, restoreDeps: deps.inventory });
  assert.equal(recovered.ok, true, JSON.stringify(recovered.refusals));
  assert.equal(recovered.action, "rolled-back");
  assert.equal(tableCount(abs(root, MARKET), "live_wal"), 1, "the un-swapped market kept its own -wal pages");
});

test("C11 (fw5 R3): recover of a cut-off update (op=update) removes the pre-built market build once", async (t) => {
  const root = makeInstall(t);
  const deps = realDeps();
  const record = {
    digest: "beef0001", dir: path.join(root, ".evejs-linux-runtime", "market-builds", "beef0001"),
    created: true, oldBinary: "externalservices/market-server/market-server", oldReceipt: "receipt.json",
  };
  fs.mkdirSync(record.dir, { recursive: true });
  const backup = byteBackupOf(root, { receipt: { committed: false, committedAt: undefined } });
  deps.state.writeState(root, { op: "update", phase: "applying", startedAt: new Date().toISOString(), installRoot: root,
    backupPath: backup.path, backup: backup.name, created: [], modulesAside: [], dataTouched: [], prebuiltMarket: record });
  const calls = [];
  deps.prebuiltMarket = { undoPrebuiltMarket(r, rec) { calls.push({ root: path.resolve(r), record: rec }); } };
  const recovered = await update.recover(root, { deps, restoreDeps: deps.inventory });
  assert.equal(recovered.ok, true, JSON.stringify(recovered.refusals));
  assert.equal(recovered.action, "rolled-back");
  assert.deepEqual(calls, [{ root: path.resolve(root), record }], "recover removed the pre-built build once");
});

// fw5 join j3: the byte safety backup records each source's stat in piece A's shape
// (hotBackup.sourceStat: ino/mtimeNs/ctimeNs as strings from a bigint stat, size a Number), so
// hotBackup.sameSourceStat and piece B's fingerprint compare it without a type mismatch.
test("J3: the undo safety backup's sourceStat has A's shape (ino String, size Number) and equals the live stat at copy time", async (t) => {
  const hotBackup = require("../../tools/lu-update/hotBackup.js");
  const root = makeInstall(t);
  const deps = realDeps();
  byteBackupOf(root);
  playAfterUpdate(root);
  const before = {};
  for (const e of realInventory.buildInventory(root, {}).entries) {
    if (e.type === "file" && e.copyMethod !== "skip-sidecar") before[e.path] = hotBackup.sourceStat(abs(root, e.path));
  }
  const undone = await update.undoUpdate(root, { yes: true, deps, now: nextNow() });
  assert.equal(undone.ok, true, JSON.stringify(undone.refusals));
  const files = undone.safetyBackup.manifest.entries.filter(e => e.type === "file" && before[e.path]);
  assert.ok(files.length > 2, "the safety backup holds the install's files");
  for (const e of files) {
    assert.equal(typeof e.sourceStat.ino, "string", `${e.path}: ino is a string`);
    assert.equal(typeof e.sourceStat.size, "number", `${e.path}: size is a Number`);
    assert.deepEqual(e.sourceStat, before[e.path], `${e.path}: the recorded stat is exactly hotBackup.sourceStat of the source`);
    assert.equal(hotBackup.sameSourceStat(e.sourceStat, before[e.path]), true);
  }
});
