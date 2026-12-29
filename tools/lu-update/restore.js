"use strict";

// b23 O3 package P3: put a backup's data back, safely.
// Spec: docs/specs/b23-update-backup-restore-SPEC.md sections 4.4.6, 4.6 and 10.
// Guide: docs/LU-UPDATE-BACKUPS.md.
//
// Order of a restore:
//   verify the backup -> program versions -> shape, servers stopped, disk -> plan (no links in
//   the way) -> maintenance lease -> safety backup of the current data ("pre-restore") ->
//   stage the backup beside its destination files and check it -> world-data level (P4) ->
//   state file "swapping" -> per file: current file aside, staged file into place -> check the
//   installed files -> state "committed" -> delete the old files -> state gone.
//
// Until "committed", any failure puts every file back as it was ("rolled back"). The state file
// lets `recover` finish a run cut off by a power cut or a kill: before the swap it cleans up,
// during the swap it rolls back, after "committed" it finishes. Recovery looks at the files
// themselves, so it is safe to run more than once. While the state file exists the server-start
// guard (guard.js) refuses to start.
//
// P1 (inventory.js) and P4 (worldLevel.js) are injected through options.deps, with a lazy default
// require; this file does not re-implement them.

const crypto = require("node:crypto");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const backup = require("./backup.js");
const runState = require("./state.js");

const { refusal, toAbs, sha256File } = backup;

class RefusedRun extends Error {
  constructor(ref) {
    super(ref.message);
    this.refusal = ref;
  }
}

// Thrown only by options.simulateCrashAt (tests): the run stops dead, as a power cut would,
// with no rollback, no cleanup and no lease release.
class SimulatedCrash extends Error {}

function lazy(file, name) {
  try {
    return require(file)[name];
  } catch (error) {
    if (error.code === "MODULE_NOT_FOUND") return null;
    throw error;
  }
}

function resolveDeps(given = {}) {
  const out = { ...given };
  const needed = ["detectInstallShape", "buildInventory", "checkServersStopped", "checkDiskSpace"];
  if (!needed.every((name) => typeof out[name] === "function")) {
    const inventory = require("./inventory.js");
    for (const name of needed) out[name] ||= inventory[name];
  }
  // P4. null = not installed: the level check is skipped.
  if (out.checkWorldLevel === undefined) out.checkWorldLevel = lazy("./worldLevel.js", "checkWorldLevel");
  // The variables as the real inventory reads them; a caller with its own inventory says what is set there.
  const real = require("./inventory.js");
  if (out.buildInventory === real.buildInventory) out.dataRootOverride ||= real.dataRootOverride;
  return out;
}

function lstatOrNull(file) {
  try {
    return fs.lstatSync(file);
  } catch {
    return null;
  }
}

// Windows refuses a rename while the server, an editor or antivirus holds the file; retry
// briefly before giving up (spec section 7).
function renameRetry(from, to) {
  for (let attempt = 0; ; attempt += 1) {
    try {
      fs.renameSync(from, to);
      return;
    } catch (error) {
      if (attempt >= 5 || !["EPERM", "EBUSY", "EACCES"].includes(error.code)) throw error;
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 100 * (attempt + 1));
    }
  }
}

function flushFile(file) {
  let fd; // Windows flushes only a handle that may write
  try { fd = fs.openSync(file, "r+"); } catch (error) {
    if (!["EACCES", "EPERM"].includes(error.code)) throw error;
    fs.chmodSync(file, 0o600); // a read-only file of the player; the staged copy gets its own mode back right after
    fd = fs.openSync(file, "r+");
  }
  try { fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
}

// A stop inside a write of the run's own lease leaves the store that is still in place with an unresolved -journal. The
// read-only check of `recover` cannot open that. One open that may write lets SQLite undo the cut-off write.
function settleHotJournal(state) {
  const item = state.phase !== "committed" && state.items.find((i) => toAbs(state.installRoot, i.path) === state.worldFile);
  if (!item) return;
  const { target, old } = itemPaths(state, item);
  if (lstatOrNull(old) || !lstatOrNull(target) || !(lstatOrNull(`${target}-journal`)?.size > 0)) return;
  const { DatabaseSync } = require("node:sqlite");
  let db = null;
  try {
    db = new DatabaseSync(target);
    db.exec("BEGIN IMMEDIATE; ROLLBACK");
  } catch { /* in use or damaged: the check that follows says it */ } finally { db?.close(); }
}

function moveInto(from, to) {
  fs.mkdirSync(path.dirname(to), { recursive: true });
  renameRetry(from, to);
}

function removeFile(file) {
  const st = lstatOrNull(file);
  if (!st) return;
  if (st.isDirectory()) fs.rmSync(file, { recursive: true, force: true });
  else fs.unlinkSync(file);
}

const SIDECARS = ["-wal", "-shm", "-journal"];

// A byte-copy backup (fw5 fast class) records each SQLite main's -wal copy beside it in the
// backup folder as a manifest sidecar: [{ suffix, size, sha256 }]. Only "-wal" is ever put back:
// a -shm is rebuilt by SQLite the first time the store opens, and a -journal is a cut-off write
// a clean snapshot never has. Both still move out with the other sidecars at the target, so
// nothing stale survives the swap. A manifest naming anything else was not written by this
// format and is refused.
const RESTORABLE_SIDECARS = ["-wal"];

// The validated sidecar records of a manifest entry, or [] when it has none. Throws on a record
// this tool cannot restore (checked once, before anything is written).
function entryPutSidecars(entry) {
  if (!Array.isArray(entry.sidecars)) return [];
  const out = [];
  for (const record of entry.sidecars) {
    if (!record || typeof record !== "object" || !RESTORABLE_SIDECARS.includes(record.suffix) ||
        typeof record.size !== "number" || record.size < 0 ||
        typeof record.sha256 !== "string" || !/^[0-9a-f]{64}$/.test(record.sha256)) {
      throw Object.assign(new Error(`the backup lists an unusable sidecar copy for ${entry.path}`), { code: "MANIFEST_SIDECAR_UNKNOWN" });
    }
    out.push({ suffix: record.suffix, size: record.size, sha256: record.sha256 });
  }
  return out;
}

// Every folder between the install root and the file must be a real folder (or missing): a link
// there would make the restore write into whatever it points at (spec 4.4.6).
function linkOnPath(root, rel) {
  const parts = rel.split("/");
  let current = root;
  for (let i = 0; i < parts.length - 1; i += 1) {
    current = path.join(current, parts[i]);
    const st = lstatOrNull(current);
    if (!st) return null;
    if (st.isSymbolicLink()) return parts.slice(0, i + 1).join("/");
    if (!st.isDirectory()) return parts.slice(0, i + 1).join("/");
  }
  return null;
}

function programFacts(installRoot) {
  const facts = backup.installFacts(installRoot);
  const stamp = facts.luStamp || {};
  return { evejsVersion: facts.evejsVersion, luBundle: stamp.bundle ?? null, luRelease: stamp.luRelease ?? null };
}

function programDifference(manifest, installRoot) {
  const now = programFacts(installRoot);
  const stamp = manifest.luStamp || {};
  const then = { evejsVersion: manifest.evejsVersion ?? null, luBundle: stamp.bundle ?? null, luRelease: stamp.luRelease ?? null };
  const differs = Object.keys(now).filter((key) => (now[key] ?? null) !== (then[key] ?? null));
  return differs.length ? { installed: now, backup: then, differs } : null;
}

// ---------------------------------------------------------------------------------------------
// The swap and its undo. Both work from the plan in the state file and from what is on disk,
// so recovery can run them again after a crash at any point.

function itemPaths(state, item) {
  const target = toAbs(state.installRoot, item.path);
  if (state.localStageId) {
    if (!/^[a-z0-9]+-[a-f0-9]{24}$/.test(state.localStageId) || !backup.isSafeRelative(item.path) ||
        !Array.isArray(item.sidecars) || item.sidecars.some(suffix => !SIDECARS.includes(suffix)) ||
        !Array.isArray(item.putSidecars || []) || (item.putSidecars || []).some(record =>
          !record || !RESTORABLE_SIDECARS.includes(record.suffix) || typeof record.sha256 !== "string") ||
        linkOnPath(state.installRoot, item.path)) throw new Error("Invalid local restore staging path");
    // Renames must stay within a single mount. In Compose the backup, world,
    // certificates and config can each have separate mount boundaries.
    const key = crypto.createHash("sha256").update(item.path).digest("hex").slice(0, 24);
    const sibling = path.join(path.dirname(target), `.lu-restore-${state.localStageId}-${key}`);
    return { target, staged: `${sibling}-new`, old: `${sibling}-old` };
  }
  // Recovery of a journal written by the old central staging layout.
  return {
    target,
    staged: toAbs(path.join(state.workDir, "new"), item.path),
    old: toAbs(path.join(state.workDir, "old"), item.path),
  };
}

function swapItem(state, item) {
  const { target, staged, old } = itemPaths(state, item);
  for (const suffix of item.sidecars) {
    if (lstatOrNull(target + suffix)) moveInto(target + suffix, old + suffix);
  }
  if (item.hadOld && lstatOrNull(target)) moveInto(target, old);
  if (item.kind === "put") moveInto(staged, target);
  // The backup's own sidecar copies (a fast-class byte snapshot carries the stopped store's -wal
  // pair) go in beside the main, after the replaced pair's sidecars have moved out.
  for (const record of item.putSidecars || []) {
    moveInto(staged + record.suffix, target + record.suffix);
  }
  // A -shm is never restored (SQLite rebuilds it on first open); anything still beside the
  // target after the move-out cannot be ours, and a stale one would poison the restored -wal's
  // shared index. Delete it.
  if (item.kind === "put" && item.sidecars.includes("-shm") && lstatOrNull(target + "-shm")) removeFile(target + "-shm");
}

function undoItem(state, item) {
  const { target, staged, old } = itemPaths(state, item);
  // The staged store was moved in, and an open since then (the check before `recover`) may have made sidecars beside it.
  // They are its own: the replaced store's moved out first. SQLite would read a -wal into whatever store lies beside it,
  // so they go before the old store comes back.
  if (item.kind === "put" && !lstatOrNull(staged) && (item.hadOld ? lstatOrNull(old) : lstatOrNull(target))) {
    for (const suffix of item.sidecars) if (!lstatOrNull(old + suffix)) removeFile(target + suffix);
  }
  if (item.hadOld) {
    // The old file was moved aside: whatever is at the target now is ours.
    if (lstatOrNull(old)) {
      removeFile(target);
      moveInto(old, target);
    }
  } else if (item.kind === "put" && !lstatOrNull(staged) && lstatOrNull(target)) {
    // A file the install did not have: the staged copy was moved into place, so remove it.
    removeFile(target);
  }
  // A sidecar the swap moved in: when nothing of the replaced pair was saved beside it (the
  // loop below only restores the ones that moved out), it is ours and must go.
  // Only when the swap got that far (the staged copy is gone, moved in): an item the run never
  // reached still has its own live -wal beside the target, and it is not ours to delete.
  for (const record of item.putSidecars || []) {
    if (lstatOrNull(old + record.suffix)) continue;
    if (lstatOrNull(staged + record.suffix)) continue;
    removeFile(target + record.suffix);
  }
  for (const suffix of item.sidecars) {
    if (lstatOrNull(old + suffix)) {
      removeFile(target + suffix);
      moveInto(old + suffix, target + suffix);
    }
  }
}

function rollBack(state) {
  for (const item of [...state.items].reverse()) undoItem(state, item);
}

// FINAL-fw-P4 r2 follow-up (piece C): the world-level check opens the STAGED copy, and a
// read-only open of a WAL-mode store leaves an empty <staged>-wal/-shm beside it; once the swap
// renames the staged file in, they belong to no database and linger in the data folder. Keep the
// sidecars the backup itself provides (the swap moves them in); remove the rest.
function removeStagedOrphans(state, item) {
  const { staged } = itemPaths(state, item);
  const putSuffixes = new Set((item.putSidecars || []).map((record) => record.suffix));
  for (const suffix of SIDECARS) {
    if (putSuffixes.has(suffix)) continue;
    removeFile(staged + suffix);
  }
}

function removeWork(state) {
  if (state.localStageId) {
    for (const item of state.items) {
      const { staged, old } = itemPaths(state, item);
      // Every staged path still present is garbage here: the swap that would use it either
      // happened (the file is gone) or never will. That covers the sidecar copies of a byte
      // backup left by a crash before the swap, and the level check's empty orphans.
      for (const file of [staged, old,
        ...SIDECARS.map(suffix => staged + suffix), ...item.sidecars.map(suffix => old + suffix)]) {
        if (lstatOrNull(file)) fs.unlinkSync(file);
      }
    }
    return;
  }
  if (state.workDir) fs.rmSync(state.workDir, { recursive: true, force: true });
}

function releaseLeftoverLease(state, warnings) {
  const recorded = [...(state.storeFences || [])];
  if (state.worldFile && state.leaseInstanceId) {
    recorded.push({ path: state.worldFile, instanceId: state.leaseInstanceId,
      ...(state.leaseIno !== undefined ? { ino: state.leaseIno } : {}) });
  }
  for (const fence of recorded) {
    if (!fence.path || !fence.instanceId || !lstatOrNull(fence.path)) continue;
    // A restore replaces the store files. A fence whose file was replaced points at data its
    // lease row never lived in (the row went with the replaced file): there is nothing to
    // release, and opening the restored store would fold its restored -wal into the main file
    // on close, so the finished restore would not stay byte-equal. Skip it. Journals from
    // before the inode was recorded keep today's behavior.
    if (fence.ino !== undefined) {
      const st = fs.statSync(fence.path);
      if (Number(st.ino) !== fence.ino) continue;
    }
    try { backup.releaseLeaseRow(fence.path, fence.instanceId); }
    catch (error) { warnings.push(`Could not release the maintenance fence for ${fence.path}: ${error.message}`); }
  }
}

function afterRestoreState(value, root, verified) {
  if (!value) return null;
  // A world move goes on after its restore (moveWorld.js): its own journal takes over in one atomic write.
  if (value.op === "move-world") {
    if (value.phase !== "placed" || typeof value.from !== "string" || path.resolve(value.installRoot || "") !== root) {
      throw new Error("Invalid world-move continuation for this verified restore");
    }
    return { ...value, installRoot: root };
  }
  if (value.op !== "undo-update" || !["program", "applying"].includes(value.phase) ||
      path.resolve(value.installRoot || "") !== root || path.resolve(value.backupPath || "") !== path.resolve(verified.path) ||
      value.backup !== verified.name || !Array.isArray(value.created) || value.created.some(rel => !backup.isSafeRelative(rel)) ||
      !Array.isArray(value.modulesAside) || !Array.isArray(value.dataTouched) || value.dataTouched.length !== 0) {
    throw new Error("Invalid undo-update continuation for this verified restore");
  }
  for (const entry of value.operatorKeep || []) {
    if (entry.path !== "_local/lu-update/settings.json" || typeof entry.exists !== "boolean" ||
        entry.exists && (typeof entry.base64 !== "string" ||
          Buffer.from(entry.base64, "base64").toString("base64") !== entry.base64 ||
          crypto.createHash("sha256").update(Buffer.from(entry.base64, "base64")).digest("hex") !== entry.sha256)) {
      throw new Error("Invalid fixed operator-setting continuation");
    }
  }
  // fw5 R3: an undo continuation may carry the pre-built market record of the update being
  // undone, so a crash before the program undo finishes can still remove that build. The
  // record's shape is G's; here it only has to be an object or absent.
  if (value.prebuiltMarket != null && typeof value.prebuiltMarket !== "object") {
    throw new Error("Invalid pre-built market continuation");
  }
  return { ...value, installRoot: root };
}

function finishJournal(root, state) {
  if (state.afterRestore) runState.writeState(root, afterRestoreState(state.afterRestore, root, {
    path: state.backup, name: state.backupName,
  }));
  else runState.clearState(root);
}

// ---------------------------------------------------------------------------------------------
// restoreBackup

/**
 * Put a backup's data back.
 *
 * backupRef: a backup folder name (from `list`) or a folder path.
 * options:
 *   allowProgramMismatch  restore even when the backup's EveJS/LU versions differ from the
 *                         installed ones (P5 undo-update, after it put the program files back)
 *   safetyBackup          false = skip the "pre-restore" backup (caller took its own)
 *   secondFolder          passed to the safety backup (undefined = from settings)
 *   runLock, lease, leases already held by the caller; otherwise every SQLite store is fenced here
 *   afterRestore          typed undo-update or move-world continuation, atomically replacing the committed journal
 *   continues             "move-world": the caller's own open journal of that kind may be replaced by this run's
 *   putOnly               true = put the backup's files in and leave every other data file alone (a world move)
 *   deps                  { detectInstallShape, buildInventory, checkServersStopped,
 *                           checkDiskSpace, checkWorldLevel (null = skip) }
 *   now                   Date for the safety backup's name
 *   onStep(step, info)    "verified", "checked", "leased", "safety-backup", "staged",
 *                         "level-checked", "swap" ({ path, index, total }), "swapped",
 *                         "installed-verified", "committed", "rollback". A throw is a failure
 *                         at that step (tests inject failures this way).
 *   simulateCrashAt(step, info) -> true   tests only: stop dead at that step, like a power cut
 *
 * Returns { ok: true, restored: { name, path, manifest }, safetyBackup: { name, path, manifest } | null,
 *           pruned, warnings, refusals: [] }
 *      or { ok: false, refusals: [Refusal], warnings, crashed? }.
 * Refusal codes: RUN_IN_PROGRESS, RUN_UNFINISHED, BACKUP_NOT_FOUND, NO_MANIFEST,
 * MANIFEST_UNREADABLE, BACKUP_DAMAGED, PROGRAM_VERSION_DIFFERS, DATA_ROOT_OVERRIDE, LINK_IN_PATH,
 * WORLD_NEWER, any
 * P1 refusal (UNKNOWN_SHAPE, SERVER_PORT_OPEN, MARKET_PORT_OPEN, LEASE_ACTIVE, LOW_DISK_*),
 * LEASE_ACTIVE from the lease itself, SAFETY_BACKUP_FAILED, RESTORE_FAILED (rolled back,
 * nothing changed), RESTORE_ROLLBACK_FAILED (nothingChanged: false; run `recover`).
 */
async function restoreBackup(installRoot, backupRef, options = {}) {
  const root = path.resolve(installRoot);
  const warnings = [];
  const onStep = typeof options.onStep === "function" ? options.onStep : () => {};
  const crashAt = typeof options.simulateCrashAt === "function" ? options.simulateCrashAt : () => false;
  const at = (step, info) => {
    if (crashAt(step, info)) throw new SimulatedCrash(step);
    onStep(step, info);
  };

  let lock = options.runLock || null;
  let ownLock = false;
  if (!lock) {
    lock = backup.acquireRunLock(root, { command: "restore" });
    if (!lock.ok) return { ...lock, warnings };
    ownLock = true;
  }

  let lease = options.lease || null;
  let held = null;
  let keeper = null;
  let state = null;
  let crashed = false;
  try {
    const unfinished = runState.readState(root);
    if (unfinished && !(options.continues === "move-world" && unfinished.op === "move-world" && unfinished.phase === "copying")) {
      throw new RefusedRun(refusal("RUN_UNFINISHED",
        `An earlier ${unfinished.op || "restore or update"} on this install did not finish.`,
        `${runState.recoverHint(root, unfinished)} to finish it, then try again.`, { state: unfinished }));
    }

    const deps = resolveDeps(options.deps);
    const dir = backup.resolveBackup(root, backupRef);
    if (!dir) {
      throw new RefusedRun(refusal("BACKUP_NOT_FOUND", "No backup was named.", "Run 'node tools/lu-update.js list' and name one."));
    }
    const read = backup.readManifest(dir);
    if (!read.ok) throw new RefusedRun(read.refusals[0]);
    // Before verifyBackup, which writes its result into the backup: a refusal for a world kept elsewhere writes nothing.
    // Asked again below, with the inventory.
    const elsewhere = backup.dataRootOverrideRefusal({ dataRootOverride: deps.dataRootOverride?.() || null }, root);
    if (elsewhere) throw new RefusedRun(elsewhere);
    const verified = await backup.verifyBackup(dir);
    if (verified.refusals && verified.refusals.length) throw new RefusedRun(verified.refusals[0]);
    if (!verified.ok) {
      throw new RefusedRun(refusal("BACKUP_DAMAGED",
        `The backup ${verified.name} is damaged: ${verified.problems.length} file(s) do not match.`,
        "Restore another backup from 'list'.", { problems: verified.problems }));
    }
    const manifest = verified.manifest;
    const continuation = afterRestoreState(options.afterRestore, root, verified);
    // A byte-copy backup keeps each SQLite main's -wal beside it in the backup folder as a
    // manifest sidecar; those copies are not entries, so verifyBackup does not reach them. Check
    // them here so bit rot is caught before anything is written, and refuse a manifest that
    // lists a sidecar this tool does not know how to restore.
    try {
      for (const entry of manifest.entries) {
        for (const record of entryPutSidecars(entry)) {
          const file = toAbs(path.join(dir, "data"), `${entry.path}${record.suffix}`);
          let st;
          try {
            st = fs.lstatSync(file);
          } catch {
            st = null;
          }
          if (!st || !st.isFile() || st.size !== record.size || (await sha256File(file)) !== record.sha256) {
            throw new RefusedRun(refusal("BACKUP_DAMAGED",
              `The backup ${verified.name} is damaged: the sidecar copy of ${entry.path}${record.suffix} does not match.`,
              "Restore another backup from 'list'.", { problems: [{ path: `${entry.path}${record.suffix}`, problem: "sidecar copy does not match" }] }));
          }
        }
      }
    } catch (error) {
      if (error instanceof RefusedRun) throw error;
      if (error.code === "MANIFEST_SIDECAR_UNKNOWN") {
        throw new RefusedRun(refusal("MANIFEST_UNREADABLE",
          `The manifest of ${verified.name} lists a sidecar copy this tool does not know (${error.message}).`,
          "Use another backup, or a newer version of this tool.", { path: verified.name }));
      }
      throw error;
    }
    at("verified", { name: verified.name });

    if (!options.allowProgramMismatch) {
      const diff = programDifference(manifest, root);
      if (diff) {
        throw new RefusedRun(refusal("PROGRAM_VERSION_DIFFERS",
          `The backup was made with other program versions (${diff.differs.join(", ")}) than the installed ones.`,
          "To go back to that version, use 'undo-update' or restore the pre-update backup with its program files.",
          diff));
      }
    }

    const shape = deps.detectInstallShape(root);
    if (!shape.backupAllowed) {
      throw new RefusedRun(shape.refusal || refusal("UNKNOWN_SHAPE", "This folder is not a recognised EveJS install.", "Run the command from the install folder."));
    }
    const servers = await deps.checkServersStopped(root, {});
    const suppliedIds = new Set([options.lease, ...(options.leases || [])].filter(Boolean).map(fence => fence.instanceId));
    const blocking = (servers.refusals || []).filter(ref => {
      if (ref.code !== "LEASE_ACTIVE") return true;
      const live = (servers.leases || []).filter(lease => lease.live);
      return !(live.length && live.every(lease => suppliedIds.has(lease.instanceId)));
    });
    if (!servers.ok && blocking.length) throw new RefusedRun(blocking[0]);
    const backupRoot = backup.defaultBackupRoot(root);
    const totalBytes = (manifest.totals && manifest.totals.bytes) || 0;
    const disk = deps.checkDiskSpace({ installRoot: root, backupRoot, neededBytes: 0, installNeededBytes: Math.ceil(totalBytes * 1.1) });
    if (!disk.ok) throw new RefusedRun(disk.refusals[0]);
    at("checked", {});

    // The plan: every file of the backup goes in; every data file the install has now that the
    // backup does not is moved out, so the result equals the backup.
    const inventory = deps.buildInventory(root, { withLogs: Boolean(manifest.withLogs) });
    const override = backup.dataRootOverrideRefusal(inventory, root);
    if (override) throw new RefusedRun(override);
    const { isSetupLockPath } = require("../../server/src/gameStore/sharedSaveSwap");
    const files = manifest.entries.filter((e) => e.type === "file" && !isSetupLockPath(e.path));
    const currentEntries = inventory.entries.filter((e) => !isSetupLockPath(e.path));
    const inBackup = new Set(files.map((e) => e.path));
    // A byte-copy entry carries its sidecar list even when the live inventory no longer calls the
    // file a store (a fast backup was taken elsewhere, or the file was replaced), so the swap
    // must treat it as a SQLite main. The fences keep their stricter rule: only files the
    // inventory itself calls a store get a maintenance lease.
    const isSqliteMain = (e) => e.sqlite === "main" || (e.sqlite && e.sqlite.tables);
    const isSnapshotMain = (e) => isSqliteMain(e) || Array.isArray(e.sidecars);
    const fenceMains = new Set([...files, ...currentEntries].filter(isSqliteMain).map((e) => e.path));
    const mains = new Set([...files, ...currentEntries].filter(isSnapshotMain).map((e) => e.path));
    const items = [];
    for (const entry of files) {
      items.push({ path: entry.path, kind: "put", sha256: entry.sha256, sidecars: mains.has(entry.path) ? SIDECARS : [],
        putSidecars: entryPutSidecars(entry) });
    }
    for (const entry of options.putOnly ? [] : currentEntries) {
      if (entry.type !== "file" || inBackup.has(entry.path) || entry.copyMethod === "skip-sidecar") continue;
      if (!backup.isSafeRelative(entry.path)) continue;
      items.push({ path: entry.path, kind: "remove", sha256: null, sidecars: mains.has(entry.path) ? SIDECARS : [], putSidecars: [] });
    }
    for (const item of items) {
      const link = linkOnPath(root, item.path);
      if (link) {
        throw new RefusedRun(refusal("LINK_IN_PATH",
          `${link} is a link or not a folder, and restoring ${item.path} would write through it.`,
          `Replace ${link} with a real folder, then run the restore again.`, { path: item.path, link }));
      }
      item.hadOld = Boolean(lstatOrNull(toAbs(root, item.path)));
    }

    const worldRel = manifest.worldDatabase || inventory.worldDatabase || null;
    if (worldRel && (!backup.isSafeRelative(worldRel) || isSetupLockPath(worldRel))) {
      throw new RefusedRun(refusal("BACKUP_WORLD_PATH", "The backup does not name a usable saved game database.",
        "Restore a backup that names the saved game database instead.", { path: worldRel }));
    }
    const worldFile = worldRel ? toAbs(root, worldRel) : null;
    // This durable guard precedes owner acquisition and the safety snapshot. It keeps core Node
    // and Rust entrants out if a long copy outlasts the old owner TTL, and keeps
    // protecting the paths when restoring a DB replaces its owner rows.
    const id = `${Date.now().toString(36)}-${crypto.randomBytes(12).toString("hex")}`;
    const journal = {
      op: "restore", phase: "prepare", installRoot: root, startedAt: new Date().toISOString(),
      backup: dir, backupName: verified.name, safetyBackup: null,
      localStageId: id, worldFile,
      leaseInstanceId: null, storeFences: [],
      items, ...(continuation ? { afterRestore: continuation } : {}),
    };
    for (const item of items) {
      const { staged, old } = itemPaths(journal, item);
      if ([staged, old, ...item.sidecars.map(suffix => old + suffix)].some(file => lstatOrNull(file))) {
        throw new Error(`Restore staging path is already occupied for ${item.path}`);
      }
    }
    state = runState.writeState(root, journal);

    // A DB target absent from the first inventory may have appeared before the
    // journal took hold. Fence it too, so a newly started writer is refused
    // rather than having its database overwritten. Recheck hadOld under these
    // fences so rollback retains the actual pre-swap files.
    const fenceEntries = [...currentEntries];
    for (const rel of fenceMains) if (lstatOrNull(toAbs(root, rel)) &&
        !fenceEntries.some(entry => entry.path === rel && entry.sqlite === "main")) {
      fenceEntries.push({ path: rel, type: "file", sqlite: "main" });
    }
    held = backup.acquireStoreLeases(root, { ...inventory, entries: fenceEntries }, options);
    if (!held.ok) throw new RefusedRun(held.refusals[0]);
    // Safety backup and staging of a big world take longer than a lease lasts.
    keeper = require("./storeFence.js").keepFences(held.leases);
    lease = held.forFile(worldFile);
    for (const item of items) item.hadOld = Boolean(lstatOrNull(toAbs(root, item.path)));
    let leaseIno;
    if (lease && worldFile) {
      try { leaseIno = Number(fs.statSync(worldFile).ino); } catch { /* replaced or gone already */ }
    }
    state = runState.writeState(root, { ...state, items,
      leaseInstanceId: lease ? lease.instanceId : null, ...(leaseIno !== undefined ? { leaseIno } : {}),
      storeFences: held.leases.map(fence => {
        const fencePath = fence.path || fence.worldFile;
        let ino;
        try { ino = Number(fs.statSync(fencePath).ino); } catch { /* replaced or gone already */ }
        return { path: fencePath, instanceId: fence.instanceId, ...(ino !== undefined ? { ino } : {}) };
      }) });
    at("leased", {});

    let safety = null;
    if (options.safetyBackup !== false) {
      const made = await backup.createBackup(root, {
        kind: "pre-restore",
        label: `before restoring ${verified.name}`,
        runLock: lock,
        lease,
        leases: held.leases,
        keeper,
        teller: options.teller,
        ignoreState: true, // Only our own durable prepare journal is active.
        skipChecks: true,
        prune: false,
        deps,
        now: options.now,
        secondFolder: options.secondFolder,
      });
      if (!made.ok) {
        const first = made.refusals[0];
        throw new RefusedRun(refusal("SAFETY_BACKUP_FAILED",
          `The safety backup of the current data failed: ${first.message}`, first.next, { refusal: first }));
      }
      warnings.push(...made.warnings);
      safety = made.backup;
      state = runState.writeState(root, { ...state, safetyBackup: safety.path });
    }
    at("safety-backup", { safetyBackup: safety && safety.path });

    // Stage each replacement on its own destination mount and verify the copy. A byte entry's
    // sidecar copies stage beside the staged main, exactly where the swap looks for them.
    for (const item of items.filter((i) => i.kind === "put")) {
      keeper.assert();
      const { staged } = itemPaths(state, item);
      fs.mkdirSync(path.dirname(staged), { recursive: true });
      await fs.promises.copyFile(toAbs(path.join(dir, "data"), item.path), staged, fs.constants.COPYFILE_EXCL);
      if ((await sha256File(staged)) !== item.sha256) throw new Error(`the staged copy of ${item.path} does not match the backup`);
      for (const record of item.putSidecars) {
        await fs.promises.copyFile(toAbs(path.join(dir, "data"), `${item.path}${record.suffix}`), staged + record.suffix, fs.constants.COPYFILE_EXCL);
        const st = fs.statSync(staged + record.suffix);
        if (st.size !== record.size || (await sha256File(staged + record.suffix)) !== record.sha256) {
          throw new Error(`the staged copy of ${item.path}${record.suffix} does not match the backup`);
        }
      }
      keeper.assert();
    }
    // On the disk before the journal says so: after a power cut a renamed but unwritten file would be empty.
    for (const item of items.filter((i) => i.kind === "put")) {
      const { staged } = itemPaths(state, item);
      for (const suffix of ["", ...item.putSidecars.map((record) => record.suffix)]) flushFile(staged + suffix);
    }
    keeper.renewExcept();
    for (const entry of files) {
      if (entry.mode === undefined) continue;
      try {
        fs.chmodSync(itemPaths(state, { path: entry.path, sidecars: [] }).staged, entry.mode);
      } catch {
        // ignored: modes are kept where the file system allows it
      }
    }
    at("staged", {});

    if (worldRel && inBackup.has(worldRel) && typeof deps.checkWorldLevel === "function") {
      const level = deps.checkWorldLevel({ dbPath: itemPaths(state, { path: worldRel, sidecars: [] }).staged });
      if (level && level.reason === "world-newer") {
        throw new RefusedRun(refusal("WORLD_NEWER",
          `The backup's world is at world-data level ${level.worldLevel}, newer than this LU version understands (${level.codeLevel}).`,
          "Install the LU release the backup came from, or restore another backup.", { level }));
      }
    }
    // The level check's read-only open may have left empty sidecars beside the staged copies
    // (FINAL-fw-P4 r2): they must not outlive the run.
    for (const item of items.filter((i) => i.kind === "put")) removeStagedOrphans(state, item);
    at("level-checked", {});

    state = runState.writeState(root, { ...state, phase: "swapping" });
    keeper.assert();
    keeper.stop(); // these leases end with the old files
    // The journal now protects every path. These tokens name the OLD DB files
    // and cannot be renewed after a replacement; supplied fences remain owned
    // by their caller. Release only ours before moving those files aside.
    warnings.push(...held.releaseOwned());
    items.forEach((item, index) => {
      swapItem(state, item);
      at("swap", { path: item.path, index, total: items.length });
    });
    at("swapped", {});

    for (const item of items) {
      const target = toAbs(root, item.path);
      if (item.kind === "put") {
        if ((await sha256File(target)) !== item.sha256) throw new Error(`${item.path} does not match the backup after the swap`);
        for (const record of item.putSidecars || []) {
          if ((await sha256File(target + record.suffix)) !== record.sha256) {
            throw new Error(`${item.path}${record.suffix} does not match the backup after the swap`);
          }
        }
      } else if (lstatOrNull(target)) {
        throw new Error(`${item.path} is still in place after the swap`);
      }
    }
    at("installed-verified", {});

    state = runState.writeState(root, { ...state, phase: "committed" });
    at("committed", {});
    return finishCommitted(root, state, { verified, safety, warnings });
  } catch (error) {
    if (error instanceof SimulatedCrash) {
      crashed = true;
      return { ok: false, crashed: true, refusals: [refusal("RUN_INTERRUPTED", `The run stopped at ${error.message}.`, "Run 'node tools/lu-update.js recover'.")], warnings };
    }
    if (state && state.phase === "committed") {
      // Everything is in place and checked: finish rather than undo.
      warnings.push(`A step after the restore failed: ${error.message}`);
      return finishCommitted(root, state, { verified: { name: state.backupName, path: state.backup, manifest: null }, safety: null, warnings });
    }
    const ref = error instanceof RefusedRun ? error.refusal : null;
    if (state) {
      try {
        if (state.phase === "swapping") {
          onStep("rollback", {});
          rollBack(state);
        }
        removeWork(state);
        keeper?.stop();
        if (held?.ok) warnings.push(...held.releaseOwned());
        runState.clearState(root);
      } catch (rollbackError) {
        return {
          ok: false,
          warnings,
          refusals: [{
            code: "RESTORE_ROLLBACK_FAILED",
            message: `The restore failed (${error.message}) and putting the old files back failed too (${rollbackError.message}).`,
            nothingChanged: false,
            next: "Do not start the server. Run 'node tools/lu-update.js recover' to finish putting the files back" +
              (state.safetyBackup ? `, or restore the safety backup ${path.basename(state.safetyBackup)}.` : "."),
            details: { error: error.message, rollbackError: rollbackError.message, safetyBackup: state.safetyBackup },
          }],
        };
      }
    }
    return {
      ok: false,
      warnings,
      refusals: [ref || refusal("RESTORE_FAILED", `The restore failed and every file was put back: ${error.message}`,
        "Check free space and file permissions, then run the restore again.", { error: error.message })],
    };
  } finally {
    keeper?.stop();
    if (!crashed && held?.ok) warnings.push(...held.releaseOwned());
    if (ownLock) lock.release();
  }
}

function finishCommitted(root, state, { verified, safety, warnings }) {
  try {
    removeWork(state);
  } catch (error) {
    if (state.localStageId) {
      return { ok: false, warnings, refusals: [{
        code: "RESTORE_CLEANUP_PENDING", nothingChanged: false,
        message: `The restored files verified, but cleanup stopped: ${error.message}`,
        next: "Run 'node tools/lu-update.js recover' before starting the server.",
      }] };
    }
    warnings.push(`Could not delete the old files in ${state.workDir}: ${error.message}`);
  }
  finishJournal(root, state);
  let pruned = { removed: [], removedItems: [], kept: [], failed: [] };
  try {
    pruned = backup.pruneInstall(root, { protect: [state.backupName] });
  } catch (error) {
    warnings.push(`Pruning old backups failed: ${error.message}`);
  }
  for (const f of pruned.failed) warnings.push(`Could not remove old backup ${f.name}: ${f.error}`);
  return {
    ok: true,
    restored: { name: verified.name, path: verified.path, manifest: verified.manifest },
    safetyBackup: safety,
    pruned,
    warnings,
    refusals: [],
  };
}

// ---------------------------------------------------------------------------------------------
// status and recover

/**
 * { unfinished, op, phase, startedAt, backup, safetyBackup, running, message, state }.
 * `running` is true while the process that wrote the state still holds the run lock.
 */
function getStatus(installRoot) {
  const state = runState.readState(installRoot);
  if (!state) return { unfinished: false, op: null, phase: null, running: false, message: "No restore or update is unfinished.", state: null };
  let running = false;
  const holder = backup.readJsonOrNull(backup.runLockPath(installRoot));
  if (holder && holder.host === os.hostname() && holder.pid !== process.pid) {
    try {
      process.kill(holder.pid, 0);
      running = true;
    } catch (error) {
      running = error.code === "EPERM";
    }
  }
  const what = runState.runName(state);
  return {
    unfinished: true,
    op: state.op || null,
    phase: state.phase || null,
    startedAt: state.startedAt || null,
    backup: state.backup || null,
    safetyBackup: state.safetyBackup || null,
    running,
    message: running
      ? `${what} is running now (started ${state.startedAt || "?"}).`
      : `${what} did not finish (started ${state.startedAt || "?"}, stopped while ${state.phase || "?"}). ${runState.recoverHint(installRoot, state)} to finish it.`,
    state,
  };
}

/**
 * Finish a run that was cut off. Before the swap: clean up. During: put the old files back.
 * After "committed": delete the old files. Then clear the state and the run's leftover lease.
 * Returns { ok: true, action: "none" | "cleaned-up" | "rolled-back" | "finished", warnings }
 *      or { ok: false, refusals }.
 */
async function recoverInterruptedRun(installRoot, options = {}) {
  const root = path.resolve(installRoot);
  const warnings = [];
  const lock = backup.acquireRunLock(root, { command: "recover" });
  if (!lock.ok) return { ...lock, warnings };
  try {
    const state = runState.readState(root);
    if (!state) return { ok: true, action: "none", warnings, refusals: [] };
    if (state.unreadable || state.op !== "restore" || !Array.isArray(state.items) ||
        (!state.workDir && !state.localStageId) || (state.localStageId && state.installRoot !== root)) {
      return {
        ok: false, warnings,
        refusals: [refusal("STATE_UNKNOWN",
          state.unreadable ? "The run state file cannot be read." : `The unfinished run is an ${state.op || "unknown"} run, which this command cannot finish.`,
          `Look at ${runState.statePath(root)}; restore the safety backup it names if the data is damaged.`,
          { state })],
      };
    }
    const deps = resolveDeps(options.deps);
    settleHotJournal(state);
    const servers = await deps.checkServersStopped(root, {});
    // The cut-off run's own maintenance lease is still live for up to 10 minutes; it is not a
    // reason to wait.
    const blocking = (servers.refusals || []).filter((r) => {
      if (r.code !== "LEASE_ACTIVE") return true;
      const live = (servers.leases || []).filter((l) => l.live);
      const own = new Set([state.leaseInstanceId, ...(state.storeFences || []).map(fence => fence.instanceId)].filter(Boolean));
      return !(live.length > 0 && live.every((l) => own.has(l.instanceId)));
    });
    if (!servers.ok && blocking.length) return { ok: false, warnings, refusals: blocking };

    let action;
    if (state.phase === "committed") action = "finished";
    else if (state.phase === "swapping") {
      rollBack(state);
      action = "rolled-back";
    } else action = "cleaned-up";
    removeWork(state);
    releaseLeftoverLease(state, warnings);
    if (state.phase === "committed") finishJournal(root, state);
    else runState.clearState(root);
    // A restore finished here ends like one that was not cut off: the keep rule runs, and the
    // caller prints each removal.
    let pruned = { removed: [], removedItems: [], kept: [], failed: [] };
    if (action === "finished") {
      try {
        pruned = backup.pruneInstall(root, { protect: [state.backupName] });
        for (const f of pruned.failed) warnings.push(`Could not remove old backup ${f.name}: ${f.error}`);
      } catch (error) {
        warnings.push(`Pruning old backups failed: ${error.message}`);
      }
    }
    return { ok: true, action, backup: state.backup, safetyBackup: state.safetyBackup, pruned, warnings, refusals: [] };
  } catch (error) {
    return {
      ok: false, warnings,
      refusals: [{ code: "RECOVER_FAILED", message: `Finishing the interrupted run failed: ${error.message}`,
        nothingChanged: false, next: "Do not start the server. Check file permissions and run 'recover' again.",
        details: { error: error.message } }],
    };
  } finally {
    lock.release();
  }
}

module.exports = {
  restoreBackup,
  recoverInterruptedRun,
  getStatus,
  readState: runState.readState,
  statePath: runState.statePath,
};
