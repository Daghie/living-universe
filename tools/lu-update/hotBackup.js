"use strict";

// Hot-apply backup (framework P4): the standard backup layout (manifest.json + data/<path>, kind "pre-update") so that
// listBackups, verifyBackup, restoreBackup and undo-update work unchanged, but taken as a BYTE COPY of every data file
// while LU is stopped. No VACUUM, no quick_check, and no maintenance lease: the tool writes nothing into any store
// (the start guard's state file plus the run lock keep writers out). A manifest that listed only the world would make
// restoreBackup REMOVE every other data file, so every inventory entry is copied.
const fs = require("node:fs");
const path = require("node:path");
const backup = require("./backup.js");

const SIDECARS = ["-wal", "-shm", "-journal"];

function refuse(code, message, next, details) {
  return { ok: false, refusals: [{ code, message, nothingChanged: true, next, ...(details ? { details } : {}) }], warnings: [] };
}

// A non-empty -wal / -journal next to a stopped store holds committed pages not yet in the main file: a byte copy of
// the main file alone would lose them. Refuse (a clean stop checkpoints and removes them).
function pendingSidecars(root, entries) {
  const found = [];
  for (const e of entries) {
    if (e.type !== "file" || !(e.sqlite === "main")) continue;
    for (const suffix of ["-wal", "-journal"]) {
      const side = `${backup.toAbs(root, e.path)}${suffix}`;
      try { if (fs.statSync(side).size > 0) found.push(`${e.path}${suffix}`); } catch { /* absent */ }
    }
  }
  return found;
}

async function createHotBackup(installRoot, options = {}) {
  const root = path.resolve(installRoot);
  const deps = options.deps;
  const inventory = deps.buildInventory(root, {});
  const override = backup.dataRootOverrideRefusal(inventory, root);
  if (override) return { ok: false, refusals: [override], warnings: [] };
  const sidecars = pendingSidecars(root, inventory.entries);
  if (sidecars.length) {
    return refuse("HOT_STORE_NOT_CLEAN", `A store was not closed cleanly (${sidecars.join(", ")} still hold data).`,
      "Start LU once and stop it normally, then run hot-apply again; or use the full update.", { files: sidecars });
  }
  const disk = deps.checkDiskSpace({ installRoot: root, backupRoot: options.backupRoot || backup.defaultBackupRoot(root), neededBytes: inventory.totals.neededBytes });
  if (!disk.ok) return { ok: false, refusals: disk.refusals, warnings: [] };

  const date = options.now instanceof Date ? options.now : new Date();
  const backupRoot = path.resolve(options.backupRoot || backup.defaultBackupRoot(root));
  const target = backup.uniqueBackupDir(backupRoot, date, "pre-update");
  const dir = target.dir;
  fs.mkdirSync(path.join(dir, "data"), { recursive: true });
  try {
    const entries = [];
    const excluded = (inventory.excluded || []).map(e => ({ ...e }));
    for (const entry of inventory.entries) {
      if (!backup.isSafeRelative(entry.path)) throw Object.assign(new Error(`the inventory named a path outside the install: ${entry.path}`), { code: "UNSAFE_PATH" });
      if (entry.type === "link") {
        entries.push({ path: entry.path, type: "link", linkTarget: entry.linkTarget, size: entry.size, category: entry.category });
        continue;
      }
      if (entry.copyMethod === "skip-sidecar") {
        excluded.push({ path: entry.path, type: "file", linkTarget: null, reason: "sqlite-sidecar", sqliteMain: entry.sqliteMain });
        continue;
      }
      const source = backup.toAbs(root, entry.path);
      const copy = backup.toAbs(path.join(dir, "data"), entry.path);
      fs.mkdirSync(path.dirname(copy), { recursive: true });
      await fs.promises.copyFile(source, copy);
      const st = fs.statSync(source);
      try { fs.chmodSync(copy, st.mode & 0o777); fs.utimesSync(copy, st.atime, st.mtime); } catch { /* best effort */ }
      const size = fs.statSync(copy).size;
      if (size !== st.size) throw new Error(`${entry.path} changed while it was copied`);
      entries.push({ path: entry.path, type: "file", linkTarget: null, category: entry.category,
        copyMethod: entry.copyMethod === "vacuum-into" ? "byte-copy" : entry.copyMethod, mode: st.mode & 0o777,
        size, sha256: await backup.sha256File(copy) });
    }
    // A source that changed during the copy (a writer slipped in) must never be certified.
    for (const e of entries) {
      if (e.type !== "file") continue;
      const now = fs.statSync(backup.toAbs(root, e.path));
      if (now.size !== e.size) throw new Error(`${e.path} changed while it was copied`);
    }
    const facts = backup.installFacts(root);
    const files = entries.filter(e => e.type === "file");
    const worldEntry = inventory.worldDatabase ? entries.find(e => e.path === inventory.worldDatabase) : null;
    let level = { level: null, source: "no-world" };
    if (worldEntry && typeof deps.readWorldLevel === "function") level = { level: deps.readWorldLevel(backup.toAbs(root, worldEntry.path)).level, source: "world" };
    const manifest = {
      format: backup.MANIFEST_FORMAT, tool: { name: backup.TOOL_NAME, version: backup.TOOL_VERSION },
      name: target.name, createdAt: date.toISOString(), kind: "pre-update",
      label: options.label == null ? null : String(options.label), pinned: true, withLogs: false, hot: true,
      os: { platform: process.platform, arch: process.arch, node: process.version },
      installRoot: root, installShape: options.shape ? { shape: options.shape.shape, adapter: options.shape.adapter, isGit: options.shape.isGit } : null,
      luStamp: facts.luStamp, evejsVersion: facts.evejsVersion, configSchemaVersion: facts.configSchemaVersion,
      worldDataLevel: level.level, worldDataLevelSource: level.source, stampWorldDataLevel: facts.stampWorldDataLevel,
      worldDatabase: inventory.worldDatabase || null, marketDatabase: inventory.marketDatabase || null,
      referenceData: { fingerprint: inventory.reference ? inventory.reference.fingerprint : null,
        tables: inventory.reference ? inventory.reference.tables : 0, entries: inventory.reference ? inventory.reference.entries : [] },
      entries, excluded,
      totals: { files: files.length, links: entries.length - files.length, bytes: files.reduce((sum, e) => sum + e.size, 0) },
      warnings: [],
    };
    backup.writeJsonAtomic(path.join(dir, backup.MANIFEST_FILE), manifest);
    return { ok: true, backup: { name: target.name, path: dir, manifest }, warnings: [], refusals: [] };
  } catch (error) {
    fs.rmSync(dir, { recursive: true, force: true });
    return refuse("BACKUP_FAILED", `The hot backup failed: ${error.message}`, "Check free space and file permissions, then run again.", { error: error.message });
  }
}

// ---------------------------------------------------------------------------------------------
// FW5 piece A (design sec 2.2 step 3 and sec 3 interface): the fast class's byte snapshot. The
// same standard backup layout as createHotBackup (manifest.json + data/<path>, kind
// "pre-update", pinned), so listBackups, verifyBackup, undo-update and restore work unchanged,
// but each SQLite main is copied WITH its -wal: the stopped pair is one consistent snapshot
// (a 64 MiB owner -wal is normal for a stopped install), the -shm is skipped because it is
// rebuilt on open, and a non-empty -journal is refused upfront (an unresolved rollback). The
// sha256 is computed on the copy stream (one read, backup.copyFileHashed) and the source stat
// (ino, size, mtimeNs, ctimeNs) is recorded before and after every copy plus once more for every
// source after the loop: a source that changed while it was copied is never certified.

function sourceStat(file) {
  const st = fs.statSync(file, { bigint: true });
  return { ino: String(st.ino), size: Number(st.size), mtimeNs: String(st.mtimeNs), ctimeNs: String(st.ctimeNs) };
}

function sameSourceStat(a, b) {
  return a.ino === b.ino && a.size === b.size && a.mtimeNs === b.mtimeNs && a.ctimeNs === b.ctimeNs;
}

function pendingJournals(root, entries) {
  const found = [];
  for (const e of entries) {
    if (e.type !== "file" || !(e.sqlite === "main")) continue;
    const side = `${backup.toAbs(root, e.path)}-journal`;
    try { if (fs.statSync(side).size > 0) found.push(`${e.path}-journal`); } catch { /* absent */ }
  }
  return found;
}

async function createFastSnapshot(installRoot, options = {}) {
  const root = path.resolve(installRoot);
  const deps = options.deps;
  const inventory = deps.buildInventory(root, {});
  const override = backup.dataRootOverrideRefusal(inventory, root);
  if (override) return { ok: false, refusals: [override], warnings: [] };
  const journals = pendingJournals(root, inventory.entries);
  if (journals.length) {
    return refuse("STORE_NOT_CLEAN", `A store was not closed cleanly (${journals.join(", ")} still holds an unresolved rollback).`,
      "Start LU once and stop it normally, then run the update again.", { files: journals });
  }
  const disk = deps.checkDiskSpace({ installRoot: root, backupRoot: options.backupRoot || backup.defaultBackupRoot(root), neededBytes: inventory.totals.neededBytes });
  if (!disk.ok) return { ok: false, refusals: disk.refusals, warnings: [] };

  const date = options.now instanceof Date ? options.now : new Date();
  const backupRoot = path.resolve(options.backupRoot || backup.defaultBackupRoot(root));
  const target = backup.uniqueBackupDir(backupRoot, date, "pre-update");
  const dir = target.dir;
  fs.mkdirSync(path.join(dir, "data"), { recursive: true });
  try {
    const entries = [];
    const excluded = (inventory.excluded || []).map((e) => ({ ...e }));
    let sidecarCount = 0;
    for (const entry of inventory.entries) {
      if (!backup.isSafeRelative(entry.path)) throw Object.assign(new Error(`the inventory named a path outside the install: ${entry.path}`), { code: "UNSAFE_PATH" });
      if (entry.type === "link") {
        entries.push({ path: entry.path, type: "link", linkTarget: entry.linkTarget, size: entry.size, category: entry.category });
        continue;
      }
      if (entry.copyMethod === "skip-sidecar") {
        excluded.push({ path: entry.path, type: "file", linkTarget: null, reason: "sqlite-sidecar", sqliteMain: entry.sqliteMain });
        continue;
      }
      const source = backup.toAbs(root, entry.path);
      const copy = backup.toAbs(path.join(dir, "data"), entry.path);
      fs.mkdirSync(path.dirname(copy), { recursive: true });
      const before = sourceStat(source);
      const copied = await backup.copyFileHashed(source, copy);
      const after = sourceStat(source);
      const plain = fs.statSync(source);
      try { fs.chmodSync(copy, plain.mode & 0o777); fs.utimesSync(copy, plain.atime, plain.mtime); } catch { /* best effort */ }
      if (!sameSourceStat(before, after) || copied.size !== fs.statSync(copy).size) throw new Error(`${entry.path} changed while it was copied`);
      const record = { path: entry.path, type: "file", linkTarget: null, category: entry.category,
        copyMethod: "byte-copy", mode: plain.mode & 0o777, size: copied.size, sha256: copied.sha256, sourceStat: after };
      if (entry.sqlite === "main") {
        record.sidecars = [];
        for (const suffix of ["-wal"]) {
          const side = `${source}${suffix}`;
          if (!fs.existsSync(side)) continue;
          const sideBefore = sourceStat(side);
          const sideCopied = await backup.copyFileHashed(side, `${copy}${suffix}`);
          const sideAfter = sourceStat(side);
          if (!sameSourceStat(sideBefore, sideAfter) || sideCopied.size !== fs.statSync(`${copy}${suffix}`).size) {
            throw new Error(`${entry.path}${suffix} changed while it was copied`);
          }
          record.sidecars.push({ suffix, size: sideCopied.size, sha256: sideCopied.sha256, sourceStat: sideAfter });
          sidecarCount += 1;
        }
      }
      entries.push(record);
    }
    // The copy is only a snapshot if NO source moved after its own copy ended either.
    for (const e of entries) {
      if (e.type !== "file" || !e.sourceStat) continue;
      const now = sourceStat(backup.toAbs(root, e.path));
      if (!sameSourceStat(now, e.sourceStat)) throw new Error(`${e.path} changed while it was copied`);
      for (const side of e.sidecars || []) {
        const sideNow = sourceStat(`${backup.toAbs(root, e.path)}${side.suffix}`);
        if (!sameSourceStat(sideNow, side.sourceStat)) throw new Error(`${e.path}${side.suffix} changed while it was copied`);
      }
    }
    const facts = backup.installFacts(root);
    const files = entries.filter((e) => e.type === "file");
    const worldEntry = inventory.worldDatabase ? entries.find((e) => e.path === inventory.worldDatabase) : null;
    let level = { level: null, source: "no-world" };
    if (worldEntry && typeof deps.readWorldLevel === "function") level = { level: deps.readWorldLevel(backup.toAbs(root, worldEntry.path)).level, source: "world" };
    const manifest = {
      format: backup.MANIFEST_FORMAT, tool: { name: backup.TOOL_NAME, version: backup.TOOL_VERSION },
      name: target.name, createdAt: date.toISOString(), kind: "pre-update",
      label: options.label == null ? null : String(options.label), pinned: true, withLogs: false, fast: true,
      os: { platform: process.platform, arch: process.arch, node: process.version },
      installRoot: root, installShape: options.shape ? { shape: options.shape.shape, adapter: options.shape.adapter, isGit: options.shape.isGit } : null,
      luStamp: facts.luStamp, evejsVersion: facts.evejsVersion, configSchemaVersion: facts.configSchemaVersion,
      worldDataLevel: level.level, worldDataLevelSource: level.source, stampWorldDataLevel: facts.stampWorldDataLevel,
      worldDatabase: inventory.worldDatabase || null, marketDatabase: inventory.marketDatabase || null,
      referenceData: { fingerprint: inventory.reference ? inventory.reference.fingerprint : null,
        tables: inventory.reference ? inventory.reference.tables : 0, entries: inventory.reference ? inventory.reference.entries : [] },
      entries, excluded,
      totals: { files: files.length, links: entries.length - files.length,
        bytes: files.reduce((sum, e) => sum + e.size + (e.sidecars || []).reduce((s, x) => s + x.size, 0), 0),
        sidecars: sidecarCount },
      warnings: [],
    };
    backup.writeJsonAtomic(path.join(dir, backup.MANIFEST_FILE), manifest);
    return { ok: true, backup: { name: target.name, path: dir, manifest }, warnings: [], refusals: [] };
  } catch (error) {
    fs.rmSync(dir, { recursive: true, force: true });
    return refuse("BACKUP_FAILED", `The fast snapshot failed: ${error.message}`, "Check free space and file permissions, then run again.", { error: error.message });
  }
}

module.exports = { createHotBackup, createFastSnapshot, pendingSidecars, SIDECARS, sourceStat, sameSourceStat };
