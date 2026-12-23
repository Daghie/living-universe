"use strict";

// FW5 piece A: the fast update class and its flow (design: drive1 lu/internal-docs/
// DESIGN-update-5min-20261215.md, sections 1.3, 2.1-2.3 and row A; owner order 15 Dec 13:01,
// update <= 5 min, no safety weakened). A fast-class update NEVER writes the world or the
// market: one byte snapshot of every data file (each SQLite main WITH its -wal), the program
// apply, a byte-identity proof, one live read-only quick_check per store (W1/W2, worker
// threads) and a pending first-start receipt with the world's fingerprint lineage. No dry-run
// rehearsal, no audits, no VACUUM, no maintenance lease, no fence rows: the state file plus the
// run lock close writer admission, and a source that changes during the copy aborts the run.
//
// SHARED INTERFACE, fixed by the design (pieces B, C, D, F, G build against exactly this):
//   fastClass(pre, { deps, installRoot }) -> { fast, reasons, refusal, line, prebuilt }
//     .refusal is a hard refusal (STORE_NOT_CLEAN); class reasons go to .reasons and the plan
//     line .line is printed either way ("Update class: fast (...)" / "Update class: full,
//     because <reasons> (about 30 min)"), and the full path then runs unchanged.
//   runFastUpdate({ root, pkg, pre, classified, options, deps, notes, warnings, log, logLines })
//     -> the same result shape as update.updateInstall; it never throws.
//   Hook call sites (design 1.3 steps 4b/4c, interface ruling R2 15 Dec): installPrebuiltModules
//     (piece F, onStep "node-modules") then installPrebuiltMarket (piece G, onStep
//     "market-binary"), resolved from deps.prebuiltModules / deps.prebuiltMarket or the sibling
//     modules ./prebuiltModules.js / ./prebuiltMarket.js. F exports { matchPrebuiltModules,
//     installPrebuiltModules }, G exports { matchPrebuiltMarket, installPrebuiltMarket }; an
//     absent module or a refused match makes the class FULL with the reason printed.
//     ctx for match:  { installRoot, packageRoot, plan, deps }
//     ctx for install: { installRoot, packageRoot, entry, backupPath, deps, log, writeState,
//                        updateProgram, track, plan }  (writeState/updateProgram/track are the
//                        run journal's own helpers: R3 has G record prebuiltMarket {digest, dir,
//                        created, oldBinary, oldReceipt} in the state file AND the backup program
//                        record before it creates the digest dir).
//   The pending first-start receipt (worldReadiness.PENDING_REL) is amended with
//     lineage = { kind: "fingerprint", world: { path, ino, size, mtimeNs, ctimeNs, sha256,
//     walSha256 | null } }, values from the snapshot manifest (piece B verifies it at start
//     and confirm; piece C restores byte entries with their -wal pairs).
//   Step names emitted through options.onStep (piece D times them): "preparing", "snapshot",
//     "backed-up", "program-saved", "guard-in", "guard-verified", "apply-file", "applied",
//     "node-modules", "market-binary", "verify", "verified", "committed", and (only with a backup-folder
//     configured) "second-copy" after the commit.
//   Test seams (deps only, like update.js's runNpmCi): deps.fastQuickCheck(file) -> boolean
//     replaces the W1/W2 worker; deps.hotBackup replaces the snapshot module.
//
// update.js requires this module at its top, so THIS module must never require update.js at
// its own top (it would see update.js's exports before they are assigned). Every use is
// updateMod() = require("./update.js"), called only from inside functions that run after
// update.js has finished loading.

const fs = require("node:fs");
const path = require("node:path");
const { Worker, isMainThread, parentPort, workerData } = require("node:worker_threads");

const fullTree = require("./fullTree.js");
const hotBackup = require("./hotBackup.js");
const { sourceStat, sameSourceStat } = hotBackup;
const launcherReceipt = require("./launcherReceipt.js");
const moonPack = require("./moonPack.js");
const worldContract = require("./worldContract.js");
const worldReadiness = require("./worldReadiness.js");
const startupReadiness = require("./startupReadiness.js");
const { recoverHint } = require("./state.js");

const { toAbs, key } = fullTree;
const CLI = "node tools/lu-update.js";
const FULL_MINUTES = "about 30 min";
const updateMod = () => require("./update.js");

class SimulatedCrash extends Error {}

// ---------------------------------------------------------------------------------------------
// Worker branch: W1/W2 read-only quick_check, one thread per store, started with the snapshot.

// W4 (design 2.3 row 12, ruling 2): the existing worldContract.validateTarget on the live world,
// unchanged, read-only (its reader opens the file readOnly), in its own thread.
// A concurrent opener (W1 and W4 open the same world at the same moment) can see a transient
// "database is locked". That is never an integrity failure: wait and retry, then report LOCKED.
const LOCKED_RE = /database is locked|SQLITE_BUSY|SQLITE_LOCKED|database table is locked/i;
const LOCK_WAIT_MS = Number(process.env.LU_FAST_LOCK_WAIT_MS) || 15000;
const LOCK_STEP_MS = 100;
function isLockedMessage(text) { return LOCKED_RE.test(String(text || "")); }
function sleepSync(ms) { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms); }
// run() returns { ok, message?, code? } or throws; a locked outcome is retried until the budget.
function withLockRetry(run, options = {}) {
  const budget = options.waitMs === undefined ? LOCK_WAIT_MS : options.waitMs;
  const started = Date.now();
  for (;;) {
    let out;
    try { out = run(); } catch (error) { out = { ok: false, message: error.message, code: error.code || null }; }
    const text = `${out.message || ""} ${out.code || ""}`;
    if (out.ok || !isLockedMessage(text)) return out;
    if (Date.now() - started >= budget) return { ...out, locked: true };
    sleepSync(LOCK_STEP_MS);
  }
}

if (!isMainThread && workerData && workerData.luFastValidate) {
  const { dbPath, target } = workerData.luFastValidate;
  const result = withLockRetry(() => {
    const r = worldContract.validateTarget({ dbPath, target });
    return { ok: Boolean(r && r.ok), message: r && r.message || null, code: r && r.code || null };
  });
  parentPort.postMessage(result);
}

if (!isMainThread && workerData && workerData.luFastQuickCheck) {
  const { file } = workerData.luFastQuickCheck;
  const result = withLockRetry(() => {
    const { DatabaseSync } = require("node:sqlite");
    const db = new DatabaseSync(file, { readOnly: true, timeout: 5000 });
    try {
      const row = db.prepare("PRAGMA quick_check").get();
      return { ok: Boolean(row && Object.values(row)[0] === "ok") };
    } finally {
      db.close();
    }
  });
  parentPort.postMessage(result);
}

function startQuickCheck(file, registry) {
  const worker = new Worker(__filename, { workerData: { luFastQuickCheck: { file } } });
  registry.push(worker);
  return new Promise((resolve) => {
    let settled = false;
    const done = (value) => { if (!settled) { settled = true; resolve(value); } };
    worker.once("message", (msg) => done({ file, ok: msg.ok === true, error: msg.message || msg.error || null, locked: msg.locked === true }));
    worker.once("error", (error) => done({ file, ok: false, error: error.message }));
    worker.once("exit", () => done({ file, ok: false, error: "the quick-check worker stopped without a result" }));
  });
}

function startValidate(dbPath, target, registry) {
  const worker = new Worker(__filename, { workerData: { luFastValidate: { dbPath, target } } });
  registry.push(worker);
  return new Promise((resolve) => {
    let settled = false;
    const done = (value) => { if (!settled) { settled = true; resolve(value); } };
    worker.once("message", (msg) => done({ file: dbPath, ok: msg.ok === true, error: msg.message || msg.code || null, kind: "contract", locked: msg.locked === true }));
    worker.once("error", (error) => done({ file: dbPath, ok: false, error: error.message, kind: "contract" }));
    worker.once("exit", () => done({ file: dbPath, ok: false, error: "the contract-check worker stopped without a result", kind: "contract" }));
  });
}

// ---------------------------------------------------------------------------------------------
// The class (design sec 2.1). Machine-checked from the precheck facts; anything that needs a
// world/market write, a conversion, a new baseline, a dependency install or a market rebuild
// without a matching prebuilt set stays on today's full path, with the reason printed.

// A non-empty -journal next to a stopped store holds an unresolved rollback: refuse (design
// sec 2.1). A -wal is fine: the fast snapshot copies the stopped pair as one consistent unit.
function journalRefusal(root, inventory) {
  const found = [];
  for (const entry of inventory.entries) {
    if (entry.type !== "file" || entry.sqlite !== "main") continue;
    const side = `${toAbs(root, entry.path)}-journal`;
    try {
      if (fs.statSync(side).size > 0) found.push(`${entry.path}-journal`);
    } catch { /* absent: a clean stop removed it */ }
  }
  if (!found.length) return null;
  return {
    code: "STORE_NOT_CLEAN", nothingChanged: true,
    message: `A store was not closed cleanly (${found.join(", ")} still holds an unresolved rollback).`,
    next: "Start LU once and stop it normally, then run the update again.",
    details: { files: found },
  };
}

// pieces F/G: deps.<name> wins when given (tests inject doubles); else the real sibling module.
// An explicit null in deps means "no prebuilt support" (full class).
const siblingModules = { prebuiltModules: () => require("./prebuiltModules.js"), prebuiltMarket: () => require("./prebuiltMarket.js") };
function prebuiltModule(deps, name) {
  if (deps && deps[name] !== undefined) return deps[name] || null;
  return siblingModules[name]();
}

function matchPrebuilt(deps, name, matchFn, ctx) {
  const mod = prebuiltModule(deps, name);
  if (!mod || typeof mod[matchFn] !== "function") return { ok: false, reason: "no prebuilt support is installed with this tool" };
  return mod[matchFn](ctx);
}

const matchWhy = (match) => (match && (match.reason || match.message)) || null;

// The saved world must already carry its identity row (design 2.1: "valid identity"); a world
// without one is first given its identity by the full path (a world write). Read-only open.
function worldIdentityProblem(worldFile) {
  let db;
  try {
    const { DatabaseSync } = require("node:sqlite");
    db = new DatabaseSync(worldFile, { readOnly: true });
    const found = require("./worldUpgrade.js").identity(db);
    return found ? null : "the saved world has no identity yet (the full path adds it)";
  } catch (error) {
    return `the saved world's identity cannot be read (${error.message})`;
  } finally {
    if (db) { try { db.close(); } catch { /* closed */ } }
  }
}

/**
 * fastClass(pre, { deps, installRoot }) -> { fast, reasons, refusal, line, prebuilt }.
 * pre = the precheck result (update.js precheck); read-only, changes nothing.
 * refusal is set only for STORE_NOT_CLEAN (the caller refuses the whole update).
 */
function fastClass(pre, { deps, installRoot } = {}) {
  const plan = pre.plan || {};
  const hard = journalRefusal(installRoot, pre.inventory);
  if (hard) {
    return { fast: false, reasons: ["a store holds an unresolved rollback journal"], refusal: hard,
      line: `Update class: full, because a store holds an unresolved rollback journal (${FULL_MINUTES})`,
      prebuilt: { nodeModules: null, market: null } };
  }
  const reasons = [];
  if ((pre.pendingSteps || []).length) reasons.push("a world step is pending");
  if ((pre.pendingMarket || []).length) reasons.push("a market step is pending");
  if (pre.sharedConversion) reasons.push("the save needs a schema conversion");
  if (pre.freshShared) reasons.push("a fresh shared-schema world must be prepared");
  if (pre.writerBaselineAdoption) reasons.push("the writer baseline must be adopted");
  if ((pre.blockers || []).length) reasons.push("the update has blockers");
  // pre.unchecked (dry run without room for copies): what the world says is unknown, not a reason.
  if (!pre.world || !pre.world.exists) reasons.push("there is no existing world");
  else if (!pre.unchecked && pre.world.level !== pre.target) reasons.push(`the world data level changes (${pre.world.level} -> ${pre.target})`);
  if (!pre.unchecked && pre.world && pre.world.exists && pre.worldFile) {
    const problem = worldIdentityProblem(pre.read ? pre.read(pre.worldFile) : pre.worldFile);
    if (problem) reasons.push(problem);
  }
  // Moon composition pack (design 2.3 row 15, ruling 2b): a missing pack is made by the full path.
  // "no-static-data" is only noticed (pre.notices carries the same text as update.js's plan).
  const moon = moonPack.needsPack(installRoot, plan.packageRoot);
  if (moon && moon.needed) reasons.push("moon-pack-missing: the install has no moon composition pack and the full path makes it");
  const installedContract = worldContract.readCodeContract(installRoot);
  if (!installedContract || !pre.contract) reasons.push("the saved-world contract could not be read");
  else if (JSON.stringify(installedContract) !== JSON.stringify(pre.contract)) reasons.push("the saved-world contract differs");
  if (pre.installed && pre.installed.liveEvejsVersion !== pre.pkgStamp.evejsVersion) {
    reasons.push(`the EveJS version changes (${pre.installed.liveEvejsVersion} -> ${pre.pkgStamp.evejsVersion})`);
  }
  // Server packages and the market program are fast too when the release carries a prebuilt
  // set/binary that matches this install (owner answer Q2, design REV 2 sec 2.1; pieces F/G).
  const prebuilt = { nodeModules: null, market: null };
  if (plan.dependencyChanged) {
    const match = matchPrebuilt(deps, "prebuiltModules", "matchPrebuiltModules",
      { installRoot, packageRoot: plan.packageRoot, plan, deps });
    // Interface ruling 3 (15 Dec): F's match returns { ok, entry, message }.
    if (match && match.ok) prebuilt.nodeModules = match.entry || {};
    else reasons.push(`server packages change and the release carries no matching prebuilt set (${matchWhy(match) || "npm ci runs"})`);
  }
  // pre.marketUnverified: the sources may be equal, but this folder has no verified program.
  if (plan.marketSourcesChanged || pre.marketUnverified) {
    const match = matchPrebuilt(deps, "prebuiltMarket", "matchPrebuiltMarket",
      { installRoot, packageRoot: plan.packageRoot, plan, deps });
    // G's real match returns { ok, entry } (and { ok:false, reason | message } otherwise).
    if (match && match.ok) prebuilt.market = match.entry || {};
    else if (plan.marketSourcesChanged) reasons.push(`the market program must be rebuilt (${matchWhy(match) || "the release carries no matching prebuilt binary"})`);
    else prebuilt.marketProblem = matchWhy(match);
  }
  // Nothing else against it, but the world was not read: the class is not known (dry run).
  if (pre.unchecked && !reasons.length) {
    return { fast: false, unknown: true, reasons, refusal: null, line: "Update class: not checked in a dry run", prebuilt };
  }
  const fast = reasons.length === 0;
  const parts = ["no world or market change"];
  if (plan.dependencyChanged && prebuilt.nodeModules) parts.push("server packages from the release");
  if (prebuilt.market) parts.push("market program from the release");
  const line = fast
    ? `Update class: fast (${parts.join("; ")})`
    : `Update class: full, because ${reasons.join("; ")} (${FULL_MINUTES})`;
  return { fast, reasons, refusal: null, line, prebuilt };
}

// ---------------------------------------------------------------------------------------------
// The flow (design sec 2.2). Same result shape as update.updateInstall; never throws.

// The pending receipt's fingerprint lineage, from the snapshot manifest (design sec 2.4).
function lineageOf(manifest, worldRel) {
  const entry = (manifest.entries || []).find((e) => e.type === "file" && key(e.path) === key(worldRel));
  if (!entry || !entry.sourceStat) return null;
  const wal = (entry.sidecars || []).find((s) => s.suffix === "-wal");
  return { kind: "fingerprint", world: { path: entry.path, ino: String(entry.sourceStat.ino), size: entry.sourceStat.size,
    mtimeNs: entry.sourceStat.mtimeNs, ctimeNs: entry.sourceStat.ctimeNs, sha256: entry.sha256,
    walSha256: wal ? wal.sha256 : null } };
}

// Amend the receipt createPending just wrote with the lineage. worldReadiness.js is piece B's
// file (it will verify the fingerprint at start and confirm); the JSON shape is the interface.
function addLineage(root, lineage) {
  if (!lineage) return;
  const file = toAbs(root, worldReadiness.PENDING_REL);
  const pending = JSON.parse(fs.readFileSync(file, "utf8"));
  const tmp = `${file}.lu-update-new`;
  fs.writeFileSync(tmp, `${JSON.stringify({ ...pending, lineage }, null, 2)}\n`);
  updateMod().renameRetry(tmp, file);
}

// Paths the update itself is allowed to write even though the inventory also lists them as
// data (carried settings, the installed-files list, the stamp, the receipts, the readiness
// files). Everything else in the snapshot must stay byte- and stat-equal.
function managedDataPaths(pre, written) {
  const managed = new Set([...(written || new Map()).keys(), ...(pre.plan.removed || [])].map(key));
  for (const rel of [".evejs-installed-files.json", "config/lu-version.json", launcherReceipt.RECEIPT_REL,
    worldReadiness.PENDING_REL, worldReadiness.READY_REL]) managed.add(key(rel));
  return managed;
}

// Data is never restored by the fast rollback unless its identity differs from the snapshot (design
// sec 2.2): a writer that slipped in anyway gets the snapshot bytes back, nothing else is touched.
// The identity of a SQLite store is its main (stat) AND its -wal (existence, size, bytes): a write
// that only reached the -wal leaves the main's stat untouched, so keying on the main alone would
// keep the sneaked rows.
function walDiffers(dest, entry) {
  const { sha256File } = updateMod();
  const recorded = (entry.sidecars || []).find((s) => s.suffix === "-wal");
  let size = null;
  try { size = fs.statSync(`${dest}-wal`).size; } catch { /* no -wal */ }
  if (!recorded) return size !== null && size > 0;
  if (size === null || size !== recorded.size) return true;
  return sha256File(`${dest}-wal`) !== recorded.sha256;
}

function restoreDataIfChanged(root, backupPath, manifest, managed) {
  if (!backupPath || !manifest) return;
  const { placeFile } = updateMod();
  for (const entry of manifest.entries || []) {
    if (entry.type !== "file" || !entry.sourceStat) continue;
    if (managed && managed.has(key(entry.path))) continue;
    if (key(entry.path).startsWith("_local/living-universe-direct-deploy/")) continue;
    const dest = toAbs(root, entry.path);
    const copy = toAbs(path.join(backupPath, "data"), entry.path);
    let now;
    try {
      now = sourceStat(dest);
    } catch {
      placeFile(dest, { source: copy });
      continue;
    }
    const mainSame = sameSourceStat(now, entry.sourceStat);
    const sqliteMain = Array.isArray(entry.sidecars); // only SQLite mains carry a sidecar list
    const walChanged = sqliteMain && walDiffers(dest, entry);
    if (mainSame && !walChanged) continue;
    if (!mainSame) placeFile(dest, { source: copy });
    for (const suffix of ["-wal", "-shm", "-journal"]) fs.rmSync(`${dest}${suffix}`, { force: true });
    for (const side of entry.sidecars || []) {
      const sideCopy = `${copy}${side.suffix}`;
      if (fs.existsSync(sideCopy)) fs.copyFileSync(sideCopy, `${dest}${side.suffix}`);
    }
  }
}

// Every changed .js must compile (design sec 2.2 step 7): no module load, no store open. A file is
// compiled the way node would load it: CommonJS inside the module wrapper (so a top-level `return`
// and a `#!` line are legal), ES module source (import/export, import.meta, top-level await) as a
// module through `node --input-type=module --check`. A real syntax error fails both.
const WRAPPER_PARAMS = ["exports", "require", "module", "__filename", "__dirname"];
const ESM_ONLY = /Cannot use import statement outside a module|Unexpected token 'export'|Cannot use 'import\.meta' outside a module|await is only valid|Unexpected reserved word/;

function esmProblem(text) {
  const run = require("node:child_process").spawnSync(process.execPath, ["--input-type=module", "--check"],
    { input: text, encoding: "utf8", maxBuffer: 8 * 1024 * 1024 });
  if (run.status === 0) return null;
  const lines = String(run.stderr || "").split("\n").map((l) => l.trim()).filter(Boolean);
  return lines.find((l) => /Error:/.test(l)) || lines[0] || "the module does not compile";
}

function compileProblem(item, text) {
  const vm = require("node:vm");
  const ext = path.extname(item.path).toLowerCase();
  if (ext !== ".mjs") {
    try {
      vm.compileFunction(text, WRAPPER_PARAMS, { filename: item.path });
      return null;
    } catch (error) {
      if (ext === ".cjs" || !ESM_ONLY.test(error.message)) return `${item.path} does not compile: ${error.message}`;
    }
  }
  const problem = esmProblem(text);
  return problem ? `${item.path} does not compile: ${problem}` : null;
}

// Data identity (design sec 2.2 step 7): every data file the update does not itself write keeps
// its snapshot-time stat; the world and market mains and their -wal re-hash to the manifest. An
// extra or missing sidecar is a change (a WAL write after the snapshot never touches the main).
function dataIdentityProblems(root, manifest, managed, worldRel, marketRel) {
  const { sha256File } = updateMod();
  const problems = [];
  const mains = new Set([worldRel, marketRel].filter(Boolean).map(key));
  for (const entry of manifest.entries || []) {
    if (entry.type !== "file") continue;
    if (managed.has(key(entry.path)) || key(entry.path).startsWith("_local/living-universe-direct-deploy/")) continue;
    const file = toAbs(root, entry.path);
    let now;
    try {
      now = sourceStat(file);
    } catch {
      problems.push(`${entry.path} disappeared during the update`);
      continue;
    }
    if (!sameSourceStat(now, entry.sourceStat)) {
      problems.push(`${entry.path} changed during the update (a writer slipped in)`);
      continue;
    }
    if (!mains.has(key(entry.path))) continue;
    if (sha256File(file) !== entry.sha256) problems.push(`${entry.path} no longer matches its snapshot bytes`);
    const recorded = new Map((entry.sidecars || []).map((s) => [s.suffix, s]));
    for (const suffix of ["-wal", "-journal"]) {
      const exists = fs.existsSync(`${file}${suffix}`);
      if (exists !== recorded.has(suffix)) {
        problems.push(`${entry.path}${suffix} ${exists ? "appeared" : "disappeared"} during the update`);
        continue;
      }
      if (!exists) continue;
      const side = recorded.get(suffix);
      const st = fs.statSync(`${file}${suffix}`);
      if (st.size !== side.size || sha256File(`${file}${suffix}`) !== side.sha256) {
        problems.push(`${entry.path}${suffix} changed during the update`);
      }
    }
  }
  return problems;
}

async function runFastUpdate(ctx) {
  const { root, pkg, pre, classified, options, deps } = ctx;
  const notes = ctx.notes || [];
  const warnings = ctx.warnings || [];
  const logLines = ctx.logLines || [];
  const log = ctx.log || (() => {});
  const U = updateMod();
  const { Refused, refusal, precheck, stepPins, guardFirst, guardRank, GUARD_FIRST, verifyGuardInPlace,
    saveProgram, updateProgram, putBack, undoPrebuiltMarketOf, verifyKeptFiles, pruneAll, removalLinesOf, releaseLeftoverPins,
    summarize, placeFile, writeJson, sha256File, sha256Text } = U;
  const onStep = typeof options.onStep === "function" ? options.onStep : () => {};
  const crashAt = typeof options.simulateCrashAt === "function" ? options.simulateCrashAt : () => false;
  let current = "preparing";
  // fw5 join j7: when update.js hands over its step timer (piece D: ms per step, the live progress
  // file, the Steps: line) the fast class marks its steps through it, so one timer covers both classes.
  const timer = ctx.timer || null;
  const atOwn = (step, info) => {
    current = step;
    if (crashAt(step, info)) throw new SimulatedCrash(step);
    onStep(step, info);
  };
  const at = timer ? (step, info) => { current = step; timer.at(step, info); } : atOwn;
  const timingTail = () => (timer ? timer.finishTimings() : {});
  let st = null;
  let backupPath = null;
  let manifest = null;
  let managed = new Set();
  let crashed = false;
  let committed = false;
  const workers = [];
  const stopWorkers = () => { for (const w of workers) { try { w.terminate(); } catch { /* already gone */ } } };
  const writeState = (patch) => {
    st = deps.state.writeState(root, { ...(st || {}), ...patch });
  };
  const track = (rel) => {
    if (fs.existsSync(toAbs(root, rel)) || (st.created || []).some((r) => key(r) === key(rel))) return;
    writeState({ created: [...(st.created || []), rel] });
  };

  try {
    // 2. Writer admission FIRST (design sec 2.2 step 2): from here the start guard refuses every
    //    LU writer and the market fence refuses. No maintenance lease, no fence rows.
    writeState({ op: "update", phase: "preparing", fast: true, startedAt: new Date().toISOString(),
      installRoot: root, packageRoot: pkg, backupPath: null, worldFile: pre.worldFile, storeFences: [],
      dataTouched: [], created: [], modulesAside: [], writerBaselineAdoption: null });
    at("preparing", {});
    // 1b. Bind the approved plan at write time (read-only re-check), exactly like the full path:
    // a release that changed, or a world fact that turned into a blocker between the plan and
    // this moment, refuses before anything is written.
    const rechecked = await precheck(root, pkg, deps, options, [], { audit: "outbox" });
    if (JSON.stringify(rechecked.pkgStamp) !== JSON.stringify(pre.pkgStamp) ||
        JSON.stringify(stepPins(rechecked.steps)) !== JSON.stringify(stepPins(pre.steps)) ||
        JSON.stringify(stepPins(rechecked.marketSteps)) !== JSON.stringify(stepPins(pre.marketSteps))) {
      throw new Refused(refusal("PACKAGE_CHANGED", "The target release changed after confirmation.", "Review the intact release and run update again."));
    }
    if (rechecked.blockers.length) {
      throw new Refused(refusal("MIGRATION_BLOCKED",
        `This update is blocked for the existing world: ${rechecked.blockers.join(" ")}`,
        "Keep using the installed version until a supported world-preserving migration is available; include these blockers in your report.",
        { blockers: rechecked.blockers }));
    }
    // fw5 join j7 (piece D): the approved plan is bound again at write time, like the full path.
    if (timer && timer.expectPlan) {
      const recheckedSha = timer.planHash(rechecked);
      if (recheckedSha !== timer.expectPlan) {
        throw new Refused(refusal("PLAN_CHANGED",
          `The target release changed after approval: its plan is no longer the approved one (approved ${timer.expectPlan}, now ${recheckedSha}).`,
          "Review the release folder, then run the update again with the plan hash it prints now.",
          { planSha256: recheckedSha, expectPlan: timer.expectPlan }));
      }
    }
    const again = fastClass(rechecked, { deps, installRoot: root });
    if (again.refusal) throw new Refused(again.refusal);
    if (!again.fast) {
      throw new Refused(refusal("FAST_CLASS_CHANGED",
        `The install or release changed after confirmation, so the fast class no longer holds (${again.reasons.join("; ")}).`,
        "Run the update again; nothing was changed."));
    }
    // 5. W1/W2: one live read-only quick_check per store, in worker threads, started with the copy.
    const quickOf = typeof deps.fastQuickCheck === "function"
      ? (file) => {
        const r = deps.fastQuickCheck(file);
        return Promise.resolve(r && typeof r === "object"
          ? { file, ok: r.ok === true, error: r.error || null, locked: r.locked === true }
          : { file, ok: r === true, error: null });
      }
      : (file) => startQuickCheck(file, workers);
    const checks = [];
    if (pre.worldFile && fs.existsSync(pre.worldFile)) checks.push(quickOf(pre.worldFile));
    if (pre.marketFile && fs.existsSync(pre.marketFile)) checks.push(quickOf(pre.marketFile));
    // W4 (design 2.3 row 12, ruling 2a): the release contract check on the live world, unchanged
    // validateTarget, read-only, in its own worker next to W1; step 8 waits for it.
    if (pre.worldFile && fs.existsSync(pre.worldFile)) {
      checks.push(typeof deps.fastValidateTarget === "function"
        ? Promise.resolve(deps.fastValidateTarget(pre.worldFile, pre.contract)).then((r) => ({ file: pre.worldFile, ok: Boolean(r && r.ok), error: r && (r.message || r.code) || null, kind: "contract" }))
        : startValidate(pre.worldFile, pre.contract, workers));
    }
    // 3. The byte snapshot: every data file, SQLite mains with their -wal pairs, sha on the copy
    //    stream, source stat before and after every copy (hotBackup.createFastSnapshot).
    const snap = deps.hotBackup || hotBackup;
    const made = await snap.createFastSnapshot(root, {
      label: options.label || `before LU ${pre.pkgStamp.luRelease}`, now: options.now, shape: pre.shape,
      backupRoot: pre.backupRoot,
      deps: { buildInventory: deps.inventory.buildInventory, checkDiskSpace: deps.inventory.checkDiskSpace, readWorldLevel: deps.worldLevel.readWorldLevel },
    });
    if (!made.ok) throw new Refused(made.refusals[0]);
    backupPath = made.backup.path;
    manifest = made.backup.manifest;
    writeState({ backupPath, backup: made.backup.name });
    at("snapshot", { backup: backupPath });
    // 4. verifyBackup (size + re-hash, sidecars included); the copy's own SQLite check is W1:
    //    the copy is proven byte-equal to the live file W1 is checking.
    const verified = await deps.backup.verifyBackup(backupPath);
    if (!verified.ok) {
      throw new Refused(refusal("BACKUP_UNVERIFIED", `The byte snapshot ${made.backup.name} did not verify, so nothing was updated.`,
        "Check the disk, then run the update again.", { backup: backupPath, problems: verified.problems }));
    }
    log(`Byte snapshot ${made.backup.name} verified (${made.backup.manifest.totals.files} files, ` +
      `${(manifest.totals.sidecars || 0)} -wal copies, all byte-equal to the stopped stores).`);
    at("backed-up", { backup: backupPath });

    // 6. The program part of the backup, then apply guard-first (unchanged machinery).
    saveProgram(root, backupPath, pre.plan, { from: pre.installed.stamp, to: pre.pkgStamp, packageRoot: pkg, fast: true });
    writeState({ op: "update", phase: "applying", fast: true, startedAt: st.startedAt, installRoot: root,
      packageRoot: pkg, backup: made.backup.name, backupPath, created: [...pre.plan.added],
      modulesAside: [], dataTouched: [], worldFile: pre.worldFile, storeFences: [] });
    at("program-saved", {});
    const written = new Map();
    const ordered = guardFirst(pre.plan.files, (f) => f.path);
    const guardCount = ordered.filter((f) => guardRank(f.path) < GUARD_FIRST.length).length;
    const guardShipped = fs.existsSync(toAbs(pkg, "server/src/_secondary/luUpdateGuard.js"));
    ordered.forEach((item, index) => {
      if (index === guardCount && guardShipped) {
        at("guard-in", { files: guardCount });
        verifyGuardInPlace(root);
        log("The server-start guard is in place; the rest of the files follow.");
        at("guard-verified", {});
      }
      at("apply-file", { path: item.path, index, total: ordered.length });
      const content = fullTree.contentFor(pre.plan, item);
      notes.push(...content.notes);
      const target = toAbs(root, item.path);
      if (content.text !== undefined) {
        placeFile(target, { text: content.text, mode: fs.existsSync(target) ? fs.statSync(target).mode & 0o777 : undefined });
        written.set(item.path, sha256Text(content.text));
      } else {
        placeFile(target, { source: content.source });
        written.set(item.path, sha256File(content.source));
      }
    });
    if (guardShipped && guardCount === ordered.length) verifyGuardInPlace(root);
    for (const rel of pre.plan.removed) {
      fs.rmSync(toAbs(root, rel), { force: true });
      U.pruneEmptyParents(root, rel);
    }
    const installedRel = pre.plan.policy.installedFilesManifest;
    track(installedRel);
    writeJson(toAbs(root, installedRel), {
      schema: "evejs.installed-files.v1",
      comment: "Written by the LU update tool and UpdateEveJS.bat. It records what the last update installed, so the " +
        "next one removes exactly what a new release drops and leaves your own files alone.",
      version: pre.pkgStamp.evejsVersion,
      installedAt: new Date().toISOString(),
      files: pre.plan.releaseFiles,
    });
    log(`Files: ${pre.plan.added.length} new, ${pre.plan.changed.length} changed, ${pre.plan.carried.length} settings carried over, ${pre.plan.removed.length} removed.`);
    at("applied", {});

    // 4b/4c (design 1.3; pieces F/G, interface ruling R2): prebuilt server packages (F), then
    // the prebuilt market binary (G). A calls install in exactly this order.
    managed = managedDataPaths(pre, written);
    // The run journal's own helpers (interface ruling 3): F builds its modulesAside journal from
    // writeState/updateProgram; G tracks the files it creates through onCreated and records its
    // digest-dir record in the state file through onStatePatch (R3).
    const hookCtx = (extra) => ({ installRoot: root, packageRoot: pkg, backupPath, deps, log, plan: pre.plan,
      writeState, updateProgram, track, onCreated: track, onStatePatch: writeState, ...extra });
    const hookFailure = (what, hook) => new Error(`installing the release's prebuilt ${what} failed: ${
      (hook && (hook.message || (hook.refusals && hook.refusals[0] && hook.refusals[0].message))) || "no result"}`);
    if (pre.plan.dependencyChanged && classified.prebuilt.nodeModules) {
      at("node-modules", {});
      const hook = installPrebuiltModules(hookCtx({ entry: classified.prebuilt.nodeModules }));
      if (!hook || hook.ok !== true) throw hookFailure("server packages", hook);
      (hook.lines || []).forEach(log);
      warnings.push(...(hook.warnings || []));
    }
    if (classified.prebuilt.market) {
      at("market-binary", {});
      const hook = installPrebuiltMarket(hookCtx({ entry: classified.prebuilt.market }));
      if (!hook || hook.ok !== true) {
        // With unchanged sources the old program is no worse than before: keep the update.
        if (pre.plan.marketSourcesChanged) throw hookFailure("market program", hook);
        const note = marketNotInstalled(hook, root, options.platform);
        warnings.push(note);
        log(note);
      } else {
        (hook.lines || []).forEach(log);
        warnings.push(...(hook.warnings || []));
      }
    }

    // 7. Stamp, receipts, then verify (existing checks + the two new fast-class proofs).
    writeState({ phase: "verifying" });
    const evejsNow = (JSON.parse(fs.readFileSync(toAbs(root, fullTree.VERSION_REL), "utf8")) || {}).evejsVersion || pre.pkgStamp.evejsVersion;
    const newStamp = { ...pre.pkgStamp, evejsVersion: evejsNow };
    track(fullTree.STAMP_REL);
    deps.stamp.writeStamp(root, newStamp);
    if (pre.shape.shape === "direct-deploy") {
      for (const n of ["install.json.previous", "managed-install.json.previous"]) track(`${fullTree.DIRECT_DEPLOY_DIR}/${n}`);
      const r = fullTree.rewriteDirectDeployReceipts({ installRoot: root, plan: pre.plan, commit: pre.pkgStamp.commit, evejsVersion: evejsNow, backupPath });
      if (!r.rewritten) warnings.push(`Launcher receipts not rewritten: ${r.reason}.`);
    }
    if (launcherReceipt.hasLauncherReceipt(root)) {
      const r = launcherReceipt.rewriteReceipt({ installRoot: root, commit: pre.pkgStamp.commit, release: pre.pkgStamp.luRelease });
      if (!r.rewritten) warnings.push(`The launcher's install receipt was not rewritten: ${r.reason}.`);
    }
    at("verify", {});
    const problems = [];
    for (const [rel, hash] of written) {
      const file = toAbs(root, rel);
      if (!fs.existsSync(file) || sha256File(file) !== hash) problems.push(`${rel} does not match the release`);
    }
    for (const rel of pre.plan.removed) if (fs.existsSync(toAbs(root, rel))) problems.push(`${rel} is still there`);
    const readBack = deps.stamp.readStamp(root);
    if (!readBack.present || !startupReadiness.sameStamp(readBack.stamp, newStamp) ||
        readBack.liveEvejsVersion !== newStamp.evejsVersion) problems.push("the LU and EveJS versions did not read back");
    verifyKeptFiles(root, backupPath, pre, written, true);
    for (const item of pre.plan.files) {
      if (!/\.js$/i.test(item.path) || item.action === "keep-player" || item.action.startsWith("carry-")) continue;
      const content = fullTree.contentFor(pre.plan, item);
      const text = content.text !== undefined ? content.text : content.source ? fs.readFileSync(content.source, "utf8") : null;
      if (text !== null) {
        const problem = compileProblem(item, text);
        if (problem) problems.push(problem);
      }
    }
    problems.push(...dataIdentityProblems(root, manifest, managed, pre.inventory.worldDatabase, pre.inventory.marketDatabase));
    if (problems.length) throw new Error(`The check after the update failed: ${problems.join("; ")}.`);
    // 8. Wait for W1/W2 (they ran in parallel with the copy and the apply). Red -> the program
    //    files go back; the world was never written.
    const checked = await Promise.all(checks);
    for (const check of checked) {
      if (!check.ok && check.locked) {
        throw new Refused(refusal("LOCKED", `${path.basename(check.file)} stayed locked by another process, so the live check could not run (this is not an integrity failure); nothing was changed.`,
          "Stop whatever has the world open (server, monitor, a SQLite tool), then run update again."));
      }
      if (!check.ok && check.kind === "contract") {
        throw new Error(`the saved world does not satisfy this release's saved-world contract (${check.error || "validateTarget"}); the world fails its check; nothing was changed.`);
      }
      if (!check.ok) {
        throw new Error(`${path.basename(check.file)} fails its integrity check (${check.error || "quick_check"}); the world fails its check; nothing was changed.`);
      }
    }
    log(`Live quick checks passed (${checked.filter((c) => c.kind !== "contract").length} stores, read-only, in parallel with the snapshot and apply); the saved world satisfies the release contract.`);
    at("verified", {});

    // 9. Pending first-start receipt with the world's fingerprint lineage; NO world write, no
    //    _lu_world_upgrades row: nothing is written into any store by the fast class.
    // The configured second (off-disk) folder is a safety copy like the full path's. It is made
    // AFTER the apply (below, own step "second-copy"); the primary snapshot already covers
    // rollback. The requirement is recorded in the committed receipt now so a cut-off run cannot
    // lose it: confirm-update will not release the primary until the second copy verified.
    const B = require("./backup.js");
    let secondFolder = null;
    try {
      secondFolder = options.secondFolder === undefined ? B.readSettings(root).secondBackupFolder : options.secondFolder;
    } catch (error) {
      warnings.push(`The second backup folder setting could not be read: ${error.message}`);
    }
    const readinessBackup = { name: made.backup.name, manifestHash: sha256File(path.join(backupPath, "manifest.json")) };
    for (const rel of [worldReadiness.PENDING_REL, worldReadiness.READY_REL]) track(rel);
    const pending = worldReadiness.createPending(root, { worldPath: pre.worldFile, backup: readinessBackup, stamp: newStamp });
    if (!pending.ok) throw new Error(pending.message || "The first-start readiness receipt could not be saved.");
    const lineage = lineageOf(manifest, pre.inventory.worldDatabase || "_local/gameStore/gamestore.sqlite");
    addLineage(root, lineage);
    if (!updateProgram(backupPath, { committed: true, committedAt: new Date().toISOString(), created: st.created,
      modules: st.modulesAside, stampWritten: newStamp, fast: true, lineage, readinessNonce: pending.pending.nonce,
      readinessBackup, worldPath: pre.worldFile, migration: null,
      secondCopy: secondFolder ? { required: true, ok: false, folder: path.resolve(secondFolder) } : null })) {
      throw new Error("Could not record applied startup metadata in the pre-update backup.");
    }
    writeState({ phase: "committed" });
    committed = true;
    at("committed", {});
    deps.state.clearState(root);
    st = null;
    if (secondFolder) {
      at("second-copy", { backup: backupPath });
      let second;
      try {
        second = await B.copyToSecondFolder(backupPath, path.resolve(secondFolder), manifest);
      } catch (error) {
        second = { ok: false, reason: error.message };
      }
      if (second.ok) {
        updateProgram(backupPath, { secondCopy: { required: true, ok: true, folder: path.resolve(secondFolder), path: second.path, verifiedAt: new Date().toISOString() } });
        log(`Second copy of ${made.backup.name} (with its -wal files) verified in ${second.path}.`);
      } else {
        warnings.push(`The second copy in ${secondFolder} failed: ${second.reason}. The primary snapshot stays pinned and is not released until a second copy verifies.`);
      }
    }
    const leftovers = releaseLeftoverPins(deps, root);
    leftovers.lines.forEach(log);
    warnings.push(...leftovers.warnings);
    let pruned = { removed: [], kept: [], failed: [] };
    try {
      pruned = pruneAll(deps, root, { backupRoot: pre.backupRoot, protect: [made.backup.name] });
      removalLinesOf(deps, pruned).forEach(log);
    } catch (error) {
      warnings.push(`Pruning old backups failed: ${error.message}`);
    }
    const done = [
      `LU ${newStamp.luRelease} (bundle ${newStamp.bundle}) files applied (fast class: the world and market were not touched). Waiting for the first start.`,
      `The pre-update byte snapshot ${made.backup.name} stays pinned until the first start is confirmed; it is the rollback point.`,
      `To go back: '${CLI} undo-update'.`,
      ...pre.notices,
    ];
    done.forEach(log);
    const timings = timingTail();
    if (timer) log(`Steps: ${timer.timingLine(timings.steps)} (wall ${Math.round(timings.wallMs / 100) / 10} s).`);
    return { ok: true, applied: true, fast: true, ready: false, phase: "applied_pending_startup", plan: summarize(pre),
      ...(timer ? { planSha256: timer.planSha256 } : {}),
      lines: done, blockers: [], notices: pre.notices, notes, backup: made.backup, stamp: newStamp, pruned,
      warnings, refusals: [], ...timings };
  } catch (error) {
    stopWorkers();
    if (error instanceof SimulatedCrash || (timer && error instanceof timer.SimulatedCrash)) {
      crashed = true;
      return { ok: false, crashed: true, step: error.message, warnings,
        refusals: [refusal("CRASHED", `Simulated stop at ${error.message}.`, `${recoverHint(root, st)}.`)], ...timingTail() };
    }
    if (committed) {
      warnings.push(`LU was installed and its rollback remains pinned, but post-update housekeeping stopped: ${error.message}`);
      return { ok: true, applied: true, fast: true, phase: "awaiting-first-start", ready: false, backupPath, warnings, refusals: [],
        lines: ["The update is installed. Run recover if an unfinished state is reported, then start LU and confirm only after verified readiness."] };
    }
    if (st && st.phase === "preparing") {
      deps.state.clearState(root);
      st = null;
    }
    if (!st) {
      if (backupPath) {
        try {
          deps.backup.setPinned(backupPath, false, { installRoot: root });
        } catch { /* best effort */ }
      }
      if (error instanceof Refused) return { ok: false, refusals: [error.refusal], warnings };
      if (error.code && String(error.code).startsWith("LU_")) {
        return { ok: false, warnings, refusals: [refusal(error.code, error.message, "Keep the existing world. Use a release with a named preserving migration for this saved state.", error.details)] };
      }
      return { ok: false, warnings, refusals: [refusal("UPDATE_FAILED", `The update stopped before changing anything: ${error.message}`,
        "Fix the cause named above and run the update again.", { step: current })] };
    }
    log(`FAILED at ${current}: ${error.message}`);
    logLines.push(`${new Date().toISOString()} Details: ${error.stack || error.message}`);
    log("Putting everything back ...");
    try {
      writeState({ phase: "rolling-back", failedAt: current, error: error.message });
      putBack(root, st);
      // The same cleanup recover runs: the digest build this run created goes with the program files.
      undoPrebuiltMarketOf(deps, root, st.prebuiltMarket, warnings, log);
      restoreDataIfChanged(root, backupPath, manifest, managed);
      deps.state.clearState(root);
      st = null;
      updateProgram(backupPath, { rolledBack: true });
      try {
        deps.backup.setPinned(backupPath, false, { installRoot: root });
      } catch { /* best effort */ }
      log("Everything was put back.");
      return { ok: false, warnings, refusals: [refusal("UPDATE_FAILED",
        `The update failed at "${current}": ${error.message} Everything was put back.`,
        `Keep playing on this version; send update.log from ${backupPath} with your report.`, { step: current, backup: backupPath })] };
    } catch (rollbackError) {
      log(`ROLLBACK FAILED: ${rollbackError.message}`);
      return { ok: false, warnings, refusals: [{
        code: "UPDATE_ROLLBACK_FAILED", nothingChanged: false,
        message: `The update failed at "${current}" (${error.message}), and putting things back failed too (${rollbackError.message}).`,
        next: `Do not start the server. ${recoverHint(root, st)}. The pre-update byte snapshot ${backupPath} is untouched; '${CLI} undo-update' or 'node tools/lu-update.js restore' can also use it.`,
        details: { step: current, backup: backupPath, error: error.message, rollbackError: rollbackError.message },
      }] };
    }
  } finally {
    stopWorkers();
    if (backupPath && logLines.length) {
      try {
        fs.appendFileSync(path.join(backupPath, "update.log"), `${logLines.join("\n")}\n`);
      } catch { /* the log is best effort */ }
    }
    void crashed;
  }
}

// ---------------------------------------------------------------------------------------------
// Hook call sites (design 1.3 steps 4b/4c; the interface header above is the contract).

function installPrebuiltModules(ctx) {
  const mod = prebuiltModule(ctx.deps, "prebuiltModules");
  if (!mod || typeof mod.installPrebuiltModules !== "function") {
    return { ok: false, message: "the prebuilt server-packages installer of this tool is unavailable" };
  }
  return mod.installPrebuiltModules(ctx);
}

function marketNotInstalled(hook, root, platform) {
  return `The ready-built market program could not be installed (${(hook && hook.message) || "no result"}) ` +
    require("./marketProgram.js").rebuildAdvice(root, platform);
}

function installPrebuiltMarket(ctx) {
  const mod = prebuiltModule(ctx.deps, "prebuiltMarket");
  if (!mod || typeof mod.installPrebuiltMarket !== "function") {
    return { ok: false, message: "the prebuilt market-program installer of this tool is unavailable" };
  }
  return mod.installPrebuiltMarket(ctx);
}

module.exports = { dataIdentityProblems, startQuickCheck, startValidate, withLockRetry, isLockedMessage, fastClass, runFastUpdate, installPrebuiltModules, installPrebuiltMarket, marketNotInstalled, lineageOf, journalRefusal };
