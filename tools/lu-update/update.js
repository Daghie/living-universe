"use strict";

// b23 O3 package P5: update a full LU install to a newer LU release, roll back on failure, undo
// an update later, confirm it. Spec: docs/specs/b23-update-backup-restore-SPEC.md sections
// 4.1, 4.5, 4.6, 5, 6 and 10. Guide: docs/LU-UPDATE-UPDATE.md.
//
// Order of an update (one log line per step; any failure after the backup rolls back):
//   pre-check (shape, servers stopped, data root, package stamp and versions, plan, migration and
//   market-step dry runs, blockers, disk) -> confirm -> maintenance lease -> pinned "pre-update"
//   backup (P2) and its verify -> program/ copy of every non-database file the update will write
//   or delete -> state file (the server-start guard refuses from here) -> apply files ->
//   node_modules set aside + npm ci (only when dependencies changed) -> world steps (P4) and
//   market steps -> stamp, receipts, new-world level -> verify -> "committed" -> state gone ->
//   the moon composition pack when the install has none (#514; a failure is a warning).
//
// Rollback works from the state file alone, so `recover` can finish it after a power cut:
//   program/ files back, files the update created deleted, node_modules renamed back, world and
//   market copied back from the backup when a step touched them. It is safe to run twice.
//
// P1-P4 are injected through options.deps ({ inventory, backup, restore, state, stamp,
// worldLevel, runNpmCi }); by default they are the sibling modules of this file. Nothing here
// re-implements them. Built-in modules only (node:sqlite for the market steps and checks).

const crypto = require("node:crypto");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { pathToFileURL } = require("node:url");
const { spawn, spawnSync } = require("node:child_process");
const { Worker, isMainThread, parentPort, workerData } = require("node:worker_threads");

const fullTree = require("./fullTree.js");
const launcherReceipt = require("./launcherReceipt.js");
const marketProgram = require("./marketProgram.js");
const standardMarket = require("./standardMarket.js");
const { createDryRunView, sweepLeftovers, isNoRoom } = require("./dryRunView.js");
const moonPack = require("./moonPack.js");
const worldUpgrade = require("./worldUpgrade.js");
const worldContract = require("./worldContract.js");
const { runStep } = require("./migrationTransaction");
const { keepFences } = require("./storeFence");
const storeJob = require("./storeJob.js");
const { createTeller, timeLine } = require("./progress.js");
const worldReadiness = require("./worldReadiness.js");
const startupReadiness = require("./startupReadiness.js");
const hotGate = require("./hotGate.js");
const hotBackup = require("./hotBackup.js");
const fastUpdate = require("./fastUpdate.js");
const prebuiltMarketModule = require("./prebuiltMarket.js");
const MARKET_REBUILD_NOTICE = "The market program must be rebuilt after this update";
const { neededConversion, prepareSharedWorld, copyStore } = require("./sharedWorldConversion.js");
const { recoverHint, listInstallStaging } = require("./state.js");

const { toAbs, key } = fullTree;

const MODULES = Object.freeze({
  inventory: "./inventory.js",
  backup: "./backup.js",
  restore: "./restore.js",
  state: "./state.js",
  stamp: "./stamp.js",
  worldLevel: "./worldLevel.js",
  progress: "./progress.js",
});
const PROGRAM_FILE = "program.json";
const PROGRAM_DIR = "program";

// The server-start guard and the recover tool go in FIRST, and come out LAST on a rollback or
// undo (real-machine test 14 Nov: an update cut off early in a b22 install left half-swapped code
// with no guard, so the server would have started on it). Order: the tool and the guard's rules,
// the recover entry point, the hook's helpers, and server/index.js (which switches the hook on)
// last of the group. Until server/index.js is swapped, nothing else of the install has changed,
// so the old server starts on its own old files; from then on the guard refuses.
const GUARD_FIRST = Object.freeze([
  "server/src/gameStore/sharedSaveSwap.js",
  "tools/lu-update/",
  "tools/lu-update.js",
  "server/src/config/dataRoot.js",
  "server/src/gameStore/storeRoot.js",
  "server/src/_secondary/luUpdateGuard.js",
  "server/index.js",
]);
const GUARD_HOOK_REL = "server/src/_secondary/luUpdateGuard.js";

function guardRank(rel) {
  const k = key(rel);
  const i = GUARD_FIRST.findIndex((p) => (p.endsWith("/") ? k.startsWith(`${key(p)}/`) : k === key(p)));
  return i < 0 ? GUARD_FIRST.length : i;
}

function guardFirst(items, pathOf = (x) => x) {
  return items.map((item, i) => ({ item, i, r: guardRank(pathOf(item)) }))
    .sort((a, b) => a.r - b.r || a.i - b.i).map((x) => x.item);
}

// After the guard group is in: start the install's own hook in a child process, the way
// server/index.js does, and require that it refuses (the state file exists). Also require
// server/index.js to call it. Anything else fails the update before any other file is swapped.
function verifyGuardInPlace(root) {
  const script = "const r=require(process.argv[1]).enforceAtStart(null,{installRoot:process.argv[2],exit(){},write(){}});" +
    "process.stdout.write(JSON.stringify({ok:r.ok,reason:r.reason||null,skipped:Boolean(r.skipped),message:r.message||''}))";
  const run = spawnSync(process.execPath, ["-e", script, toAbs(root, GUARD_HOOK_REL), root], { encoding: "utf8", timeout: 60000, windowsHide: true });
  let result = null;
  try {
    result = JSON.parse(run.stdout);
  } catch {
    result = null;
  }
  const index = fs.existsSync(toAbs(root, "server/index.js")) ? fs.readFileSync(toAbs(root, "server/index.js"), "utf8") : "";
  if (!result || result.ok !== false || result.reason !== "run-unfinished") {
    throw new Error(`the server-start guard did not take hold (${result ? JSON.stringify(result) : (run.stderr || "").trim().split(/\r?\n/)[0] || "no answer"})`);
  }
  if (!/luUpdateGuard/.test(index) || !/enforceAtStart/.test(index)) throw new Error("server/index.js does not call the server-start guard");
  return result;
}
const MODULES_DIR = "modules";
const { BIRTH_REL } = startupReadiness;
const OPERATOR_KEEP_ON_UNDO = Object.freeze(["_local/lu-update/settings.json"]);
const MARKET_STEPS_TABLE = "_lu_market_steps";
const NODE_MODULE_DIRS = Object.freeze(["", "server"]);
const SIDECARS = Object.freeze(["-wal", "-shm", "-journal"]);
const CLI = "node tools/lu-update.js";

class Refused extends Error {
  constructor(ref) {
    super(ref.message);
    this.refusal = ref;
  }
}

class SimulatedCrash extends Error {}

function refusal(code, message, next, details) {
  const out = { code, message, nothingChanged: true, next };
  if (details !== undefined) out.details = details;
  return out;
}

function refused(ref, extra = {}) {
  return { ok: false, refusals: [ref], warnings: [], ...extra };
}

// ---------------------------------------------------------------------------------------------
// Dependencies

// Windows runs npm through npm.cmd, which spawnSync can only start through the shell.
function npmInvocation(platform = process.platform) {
  const win = platform === "win32";
  return { command: win ? "npm.cmd" : "npm", args: ["ci"], shell: win };
}

function runChild(command, args, options, captureStdout = false) {
  return new Promise((resolve) => {
    let output = "";
    let stdout = "";
    const child = spawn(command, args, { ...options, windowsHide: true });
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    const collect = data => { output = (output + data).slice(-4000); };
    child.stdout.on("data", data => {
      collect(data);
      if (captureStdout) stdout = (stdout + data).slice(-(64 * 1024 * 1024));
    });
    child.stderr.on("data", collect);
    child.once("error", error => resolve({ ok: false, code: null, output: error.message }));
    child.once("close", code => resolve({ ok: code === 0, code, output, ...(captureStdout ? { stdout } : {}) }));
  });
}

function defaultNpmCi({ cwd, production = false }) {
  const npm = npmInvocation();
  return runChild(npm.command, production ? [...npm.args, "--omit=dev"] : npm.args, { cwd, shell: npm.shell });
}

// A Node maintenance script of the install, run by the same Node as this tool.
function defaultRunNode({ cwd, script, args = [], env }) {
  return runChild(process.execPath, [script, ...args], { cwd, env: env && { ...process.env, ...env } }, true);
}

function resolveDeps(given = {}) {
  const deps = { ...given };
  const missing = [];
  for (const [name, file] of Object.entries(MODULES)) {
    if (deps[name]) continue;
    try {
      deps[name] = require(file);
    } catch (error) {
      if (error.code !== "MODULE_NOT_FOUND") throw error;
      missing.push(file.slice(2));
    }
  }
  if (!deps.runNpmCi) deps.runNpmCi = defaultNpmCi;
  if (!deps.runNode) deps.runNode = defaultRunNode;
  if (!deps.runMoonGenerator) deps.runMoonGenerator = moonPack.defaultRun;
  if (!deps.checkWriterBaseline) deps.checkWriterBaseline = marketProgram.checkWriterFenceBaseline;
  if (!deps.checkWorldWriterBaseline) deps.checkWorldWriterBaseline = worldUpgrade.checkWriterBaseline;
  return { deps, missing };
}

// Backup keep rule (owner, 14 Nov 2026): the P2 module prunes both folders and logs each removal.
function pruneAll(deps, root, options) {
  if (typeof deps.backup.pruneInstall === "function") return deps.backup.pruneInstall(root, options);
  return deps.backup.pruneBackups(options.backupRoot, { protect: options.protect });
}

function removalLinesOf(deps, pruned) {
  if (typeof deps.backup.removalLines === "function") return deps.backup.removalLines(pruned);
  return ((pruned && pruned.removed) || []).map((n) => `Removed old backup ${n}.`);
}

function spaceLines(deps, root, options) {
  if (typeof deps.backup.spaceReport !== "function") return [];
  try {
    return deps.backup.spaceReport(root, options).lines;
  } catch (error) {
    return [`Backup folder size and free space could not be read: ${error.message}.`];
  }
}

function inventoryDeps(deps) {
  return { ...deps.inventory, readWorldLevel: deps.worldLevel.readWorldLevel };
}

// ---------------------------------------------------------------------------------------------
// Small file helpers

function sha256File(file) {
  return require("./fileHash").sha256FileStream(file);
}

function sha256Text(text) {
  return crypto.createHash("sha256").update(text).digest("hex");
}

function readJson(file) {
  try {
    return JSON.parse(fs.readFileSync(file, "utf8").replace(/^﻿/, ""));
  } catch {
    return null;
  }
}

function writeJson(file, value) {
  fullTree.writeTextAtomic(file, `${JSON.stringify(value, null, 2)}\n`);
}

function renameRetry(from, to) {
  for (let attempt = 0; ; attempt += 1) {
    try {
      fs.renameSync(from, to);
      return;
    } catch (error) {
      // Windows: antivirus and indexers hold files open briefly.
      if (attempt >= 4 || !["EPERM", "EBUSY", "EACCES"].includes(error.code)) throw error;
      const until = Date.now() + 250;
      while (Date.now() < until) { /* short wait */ }
    }
  }
}

// Copy into place through a temp file beside the target, then rename: a reader never sees half.
function placeFile(target, { source, text, mode, flush = false }) {
  fs.mkdirSync(path.dirname(target), { recursive: true });
  const tmp = `${target}.lu-update-new`;
  if (text !== undefined) fs.writeFileSync(tmp, text, { flush });
  else fs.copyFileSync(source, tmp);
  placeCopied(target, source, mode);
}

function placeCopied(target, source, mode) {
  const tmp = `${target}.lu-update-new`;
  const m = mode !== undefined ? mode : source ? fs.statSync(source).mode & 0o777 : undefined;
  if (m !== undefined) {
    try {
      fs.chmodSync(tmp, m);
    } catch {
      // modes are kept where the file system allows it
    }
  }
  renameRetry(tmp, target);
}

function removeWithSidecars(file) {
  for (const suffix of ["", ...SIDECARS]) fs.rmSync(`${file}${suffix}`, { force: true });
}

// Remove folders a removed or deleted file left empty, up to (not including) the install root.
function pruneEmptyParents(root, rel) {
  let dir = path.dirname(toAbs(root, rel));
  const top = path.resolve(root);
  while (dir.startsWith(top) && dir !== top && !key(path.relative(top, dir)).startsWith("_backup")) {
    try {
      if (fs.readdirSync(dir).length) return;
      fs.rmdirSync(dir);
    } catch {
      return;
    }
    dir = path.dirname(dir);
  }
}

function hasTable(file, table) {
  const { DatabaseSync } = require("node:sqlite");
  const db = new DatabaseSync(file, { readOnly: true });
  try {
    return Boolean(db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(table));
  } finally {
    db.close();
  }
}

function dirSize(dir) {
  let total = 0;
  const stack = [dir];
  while (stack.length) {
    const d = stack.pop();
    let names;
    try {
      names = fs.readdirSync(d);
    } catch {
      continue;
    }
    for (const n of names) {
      const p = path.join(d, n);
      const st = fs.lstatSync(p);
      if (st.isDirectory()) stack.push(p);
      else total += st.size;
    }
  }
  return total;
}

function backupRootOf(deps, root) {
  return typeof deps.backup.defaultBackupRoot === "function" ? deps.backup.defaultBackupRoot(root) : path.join(root, "_backup", "lu-data");
}

// `times` ({ leaseMs, everyMs }) is for tests: a lock that lasts a second instead of ten minutes.
function acquireFence(file, times) {
  const fence = require("./storeFence").acquireStoreFence(file, { ownerRole: "maintenance", exclusive: true, leaseMs: times?.leaseMs });
  if (!fence.ok) throw new Refused(fence.refusals[0]);
  return fence;
}

// pre.read maps a database to the file to open (a private copy in a dry run); absent = the file itself.
const readOf = (pre) => pre.read || ((file) => file);

async function prepareGameStore(pre, deps, dataRoot = null, keeper = null) {
  const target = pre.sharedConversion || pre.freshShared;
  if (!target) return null;
  try {
    return await prepareSharedWorld({
      packageRoot: pre.plan.packageRoot, scratchDir: pre.scratchDir || path.join(pre.backupRoot, ".work"), target, deps,
      worldFile: pre.sharedConversion ? (dataRoot ? toAbs(dataRoot, pre.inventory.worldDatabase) : readOf(pre)(pre.worldFile)) : null,
      marketFile: pre.sharedConversion && pre.marketFile ? (dataRoot ? toAbs(dataRoot, pre.inventory.marketDatabase) : readOf(pre)(pre.marketFile)) : null,
      backupReady: Boolean(dataRoot), keeper,
    });
  } catch (error) {
    throw new Refused(refusal("SHARED_SCHEMA_CONVERSION_FAILED",
      `Could not prepare shared schema ${target.schemaVersion}: ${error.message}`,
      "Keep the installed save and report the conversion error to LU."));
  }
}

function savePreparationTarget(packageRoot, worldFile, worldExists) {
  if (worldExists) return { sharedConversion: neededConversion(packageRoot, worldFile), freshShared: null };
  const fresh = require("./worldLevel.js").sharedSchemaOf(packageRoot);
  return { sharedConversion: null, freshShared: fresh.schemaVersion ? fresh : null };
}

async function publishPreparedGame(worldFile, prepared, oldLease, fences, times) {
  if (oldLease) {
    oldLease.release();
    fences.splice(fences.indexOf(oldLease), 1);
  }
  fs.mkdirSync(path.dirname(worldFile), { recursive: true });
  for (const suffix of SIDECARS) fs.rmSync(worldFile + suffix, { force: true });
  // Awaited: the other stores' locks are renewed meanwhile.
  const { sha256File: hashOf } = require("./backup.js");
  await fs.promises.copyFile(prepared.file, `${worldFile}.lu-update-new`);
  placeCopied(worldFile, prepared.file);
  if (await hashOf(worldFile) !== await hashOf(prepared.file)) {
    throw new Error("The published Game differs from the verified shared-schema copy.");
  }
  const replacement = acquireFence(worldFile, times);
  fences.push(replacement);
  return replacement;
}

// proof = { source, leaseOf }: the read of the live world the copy was made from. One read of the raised copy, held
// against it, proves the copy, every step and the identity together. A copy has no lock to keep: only `teller` ticks.
function rehearseCopies({ world, market, codeRoot, contract, steps, target, pendingMarket, proof = null, teller = null }) {
  worldUpgrade.migrate({ dbPath: world, codeRoot, target: contract, steps, targetLevel: target, createIdentity: true, proveLater: Boolean(proof), keeper: teller });
  if (proof) {
    const raised = worldUpgrade.capture(world, { leaseOf: proof.leaseOf, exactRows: true });
    try { worldUpgrade.prove(proof.source, raised); }
    catch (error) {
      throw Object.assign(new Error(`The migration failed on the trial copy: ${error.message}`), { code: "LU_MIGRATION_APPLY", details: error.details, cause: error });
    }
  }
  if (fs.existsSync(market)) applyMarketSteps(market, pendingMarket, () => {}, undefined, teller);
  return { ok: true };
}

// How this run proves that no saved row was lost, doubled or changed (docs/LU-WORLD-MIGRATIONS.md). Backup snapshots,
// rehearsal and final evidence share one continuously fenced source.
// exact (no pending step may rewrite protected rows): the world is read three times. `before` is held against the
// raised trial copy, before the live world is touched, and against the live world after the last write, inside the
// transaction of that write. Otherwise every step also reads the world before and after itself, as it always did.
function readBefore({ worldFile, lease, marketFile, marketLease, otherStores, raised, pendingMarket, keeper, teller }) {
  const exact = worldUpgrade.exactFor(raised);
  const world = fs.existsSync(worldFile) ? worldUpgrade.capture(worldFile, { lease, exactRows: exact, populationProjection: !exact, keeper, teller }) : null;
  const market = marketFile && fs.existsSync(marketFile) ? worldUpgrade.capture(marketFile, { lease: marketLease, exactRows: !pendingMarket.length, keeper, teller }) : null;
  for (const store of otherStores) store.before = worldUpgrade.capture(store.file, { lease: store.lease, exactRows: true, keeper, teller });
  return { exact, world, market };
}
function proveOthers({ before, marketFile, marketLease, otherStores, pendingMarket, keeper }) {
  if (before.market) worldUpgrade.prove(before.market, worldUpgrade.capture(marketFile, { lease: marketLease, exactRows: !pendingMarket.length, keeper }));
  for (const store of otherStores) worldUpgrade.prove(store.before, worldUpgrade.capture(store.file, { lease: store.lease, exactRows: true, keeper }));
}
// Said before the question, and in a run that asks none: how long this takes here.
// besides: the work of this run that the size of the saved data says nothing about.
function raiseTime(root, inventory, raised, besides = []) {
  const stores = inventory.entries.filter((entry) => entry.type === "file" && entry.sqlite === "main");
  const line = timeLine({ bytes: stores.reduce((sum, entry) => sum + entry.size, 0), files: stores.map((entry) => toAbs(root, entry.path)),
    job: "raise", exact: worldUpgrade.exactFor(raised) });
  const more = besides.filter(Boolean);
  return more.length ? `${line} More time on top for: ${more.join(", ")}.` : line;
}
const updateTime = (root, pre) => raiseTime(root, pre.inventory, pre.pendingSteps, [pre.plan.dependencyChanged && "installing the server packages",
  pre.sharedConversion && "converting the saved world"]).replace(/^Takes/, "The saved world takes");
const trialProof = (before, prepared, lease) => (before.exact && before.world && !prepared ? { source: before.world, leaseOf: { instanceId: lease.instanceId } } : null);
const finalProof = (before, raised) => (before.world ? { proveFrom: { source: before.world, exactRows: before.exact,
  projections: [...new Set(raised.flatMap((step) => step.preservation || []))] } } : {});

function stepPins(steps) { return steps.map(({ id, contentHash }) => [id, contentHash]); }

async function rehearseInWorker(input, keeper) {
  let worker;
  const work = new Promise((resolve, reject) => {
    let response;
    let failure;
    worker = new Worker(__filename, { workerData: { luUpdaterRehearsal: input } });
    worker.once("message", (value) => { response = value; });
    worker.once("error", (error) => { failure = error; });
    worker.once("exit", (code) => {
      if (failure) reject(failure);
      else if (code !== 0 || !response) {
        reject(new Error(`The update rehearsal worker stopped without a result (exit ${code}).`));
      } else if (response.error) {
        const { message, ...details } = response.error;
        reject(Object.assign(new Error(message), details));
      } else if (response.result?.ok === true) resolve(response.result);
      else reject(new Error("The update rehearsal worker did not report success."));
    });
  });
  work.catch(() => {});
  try { return await (keeper ? Promise.race([work, keeper.lost]) : work); }
  catch (error) { await worker.terminate(); throw error; }
}

async function rehearse(pre, backupPath, deps, preparedWorld = null, { keeper = null, proof = null, teller = null } = {}) {
  // A dry run of update works outside the target folder (pre.scratchDir).
  const work = pre.scratchDir || path.join(pre.backupRoot, ".work");
  // The path is fixed below this install's backup root; never use data paths
  // read from a migration or a save as recursive cleanup targets.
  const createdWork = !fs.existsSync(work);
  fs.mkdirSync(work, { recursive: true });
  if (!fs.lstatSync(work).isDirectory()) throw new Error("The migration rehearsal directory is redirected.");
  const dir = fs.mkdtempSync(path.join(work, "continuity-"));
  try {
    const files = [[pre.inventory.worldDatabase, "world.sqlite"], [pre.inventory.marketDatabase, "market.sqlite"]];
    for (const [rel, name] of files) {
      const target = path.join(dir, name);
      if (name === "world.sqlite" && preparedWorld) await fs.promises.copyFile(preparedWorld.file, target);
      else if (rel && backupPath) await fs.promises.copyFile(toAbs(path.join(backupPath, "data"), rel), target);
      else if (rel) await copyStore(deps, readOf(pre)(toAbs(pre.plan.installRoot, rel)), target, keeper);
    }
    const input = { world: path.join(dir, "world.sqlite"), market: path.join(dir, "market.sqlite"),
      codeRoot: pre.plan.packageRoot, contract: pre.contract, target: pre.target, proof };
    if (!backupPath || deps.worldLevel.loadSteps !== require("./worldLevel.js").loadSteps) {
      return rehearseCopies({ ...input, steps: pre.steps, pendingMarket: pre.pendingMarket, teller });
    }
    // Auditing the copied world can outlast the live store leases. The main
    // thread retains the exact fences and renews them until the worker joins.
    return await rehearseInWorker({ ...input, worldPins: stepPins(pre.steps),
      marketPins: stepPins(pre.marketSteps), pendingMarketIds: pre.pendingMarket.map(step => step.id) }, keeper);
  } finally {
    for (const name of ["world.sqlite", "market.sqlite"]) removeWithSidecars(path.join(dir, name));
    fs.rmdirSync(dir);
    if (createdWork) {
      try { fs.rmdirSync(work); }
      catch (error) { if (!["ENOENT", "ENOTEMPTY"].includes(error.code)) throw error; }
    }
  }
}

function verifyKeptFiles(root, backupPath, pre, written, skipStores = false, keeper = null) {
  const manifest = readJson(path.join(backupPath, "manifest.json"));
  if (!manifest || !Array.isArray(manifest.entries)) throw new Error("The verified backup manifest disappeared.");
  const managed = new Set([...written.keys(), ...pre.plan.removed].map(key));
  // FW5 piece A: the fast class excludes the SQLite stores here - they are proven by its own
  // data-identity step (stat + re-hash of the mains AND their -wal), which is strictly stronger
  // than a main-file hash: a WAL write never touches the main file's bytes.
  const stores = skipStores ? new Set((pre.inventory.entries || [])
    .filter((e) => e.type === "file" && e.sqlite === "main").map((e) => key(e.path))) : null;
  for (const entry of manifest.entries) {
    if (entry.type !== "file" || entry.sqlite || managed.has(key(entry.path)) ||
        ["config/lu-version.json", ".evejs-installed-files.json"].includes(key(entry.path)) ||
        key(entry.path).startsWith("_local/living-universe-direct-deploy/") ||
        (stores && stores.has(key(entry.path)))) continue;
    keeper?.tick();
    const current = toAbs(root, entry.path);
    if (!fs.existsSync(current) || sha256File(current) !== entry.sha256) throw new Error(`Protected persistent file ${entry.path} changed during the update.`);
  }
}

function persistentPaths(inventory) {
  return inventory.entries.filter(entry => entry.type === "file" && !["wal", "shm", "journal"].includes(entry.sqlite))
    .map(entry => entry.path);
}

function fenceOtherStores(root, inventory, knownFiles, fences, times) {
  const stores = [];
  for (const entry of inventory.entries) {
    if (entry.type !== "file" || entry.sqlite !== "main") continue;
    const file = toAbs(root, entry.path);
    if (knownFiles.includes(file)) continue;
    const lease = acquireFence(file, times); fences.push(lease);
    stores.push({ file, lease });
  }
  return stores;
}

// ---------------------------------------------------------------------------------------------
// Market steps (spec 5): tools/lu-update/market-steps/NNNN-name.js in the package,
//   module.exports = { description, check?(db), apply(db) }
// Each runs once, in its own transaction, recorded in the market file's _lu_market_steps.

function loadMarketSteps(dir) {
  let names;
  try {
    names = fs.readdirSync(dir);
  } catch (error) {
    if (error.code === "ENOENT") return [];
    throw error;
  }
  return names.filter((n) => /^\d{4}-[A-Za-z0-9][A-Za-z0-9_-]*\.js$/.test(n)).sort().map((n) => {
    const mod = require(path.join(dir, n));
    if (typeof mod.apply !== "function" || typeof mod.description !== "string") {
      const error = new Error(`Market step ${n} needs a description and apply(db).`);
      error.code = "LU_MARKET_STEP_SHAPE";
      throw error;
    }
    if (mod.schemaTransitions !== undefined && (!Array.isArray(mod.schemaTransitions) || mod.schemaTransitions.length)) {
      throw Object.assign(new Error(`Market step ${n} declares a SQL schema change. This release has no end-to-end preservation proof for SQL schema changes.`),
        { code: "LU_SQL_SCHEMA_MIGRATION_UNSUPPORTED" });
    }
    return { id: n.slice(0, -3), description: mod.description, check: mod.check, apply: mod.apply,
      contentHash: sha256File(path.join(dir, n)) };
  });
}

function pendingMarketSteps(marketFile, steps) {
  if (!marketFile || !fs.existsSync(marketFile)) return [];
  if (!hasTable(marketFile, MARKET_STEPS_TABLE)) return steps;
  const { DatabaseSync } = require("node:sqlite");
  const db = new DatabaseSync(marketFile, { readOnly: true });
  try {
    const hashed = db.prepare(`PRAGMA table_info(${MARKET_STEPS_TABLE})`).all().some(c => c.name === "content_hash");
    const rows = db.prepare(`SELECT id${hashed ? ",content_hash" : ""} FROM ${MARKET_STEPS_TABLE}`).all();
    for (const row of rows) {
      const step = steps.find(item => item.id === row.id);
      if (!step || row.content_hash && row.content_hash !== step.contentHash) throw new Error(`Applied market migration ${row.id} is missing or changed in this release.`);
    }
    const done = new Set(rows.map(row => row.id));
    return steps.filter((s) => !done.has(s.id));
  } finally {
    db.close();
  }
}

function applyMarketSteps(file, steps, log, lease, keeper = null) {
  const { DatabaseSync } = require("node:sqlite");
  const db = new DatabaseSync(file);
  try {
    db.exec("PRAGMA busy_timeout = 5000");
    for (const step of steps) {
      db.exec("BEGIN IMMEDIATE");
      try {
        if (lease) lease.renewInTransaction(db);
        const before = worldUpgrade.capture(db, { lease, keeper });
        if (typeof step.check === "function") {
          const verdict = runStep(db, () => step.check(db));
          if (verdict === false || (verdict && verdict.ok === false)) throw new Error(`Market step ${step.id} cannot run: ${(verdict && verdict.reason) || "its check failed"}.`);
        }
        db.exec(`CREATE TABLE IF NOT EXISTS ${MARKET_STEPS_TABLE} (id TEXT PRIMARY KEY, description TEXT NOT NULL, applied_at TEXT NOT NULL)`);
        if (!db.prepare(`PRAGMA table_info(${MARKET_STEPS_TABLE})`).all().some(c => c.name === "content_hash")) db.exec(`ALTER TABLE ${MARKET_STEPS_TABLE} ADD COLUMN content_hash TEXT`);
        runStep(db, () => step.apply(db));
        db.prepare(`INSERT INTO ${MARKET_STEPS_TABLE} (id, description, applied_at,content_hash) VALUES (?, ?, ?, ?)`).run(step.id, step.description, new Date().toISOString(), step.contentHash);
        if (lease) lease.renewInTransaction(db, { allowExpiredWhileLocked: true });
        worldUpgrade.prove(before, worldUpgrade.capture(db, { lease, keeper }));
        if (lease) lease.renewInTransaction(db, { allowExpiredWhileLocked: true });
        db.exec("COMMIT");
      } catch (error) {
        try { db.exec("ROLLBACK"); } catch { /* already ended */ }
        throw new Error(`Market step ${step.id} failed and was undone: ${error.message}`);
      }
      log(`Market step ${step.id}: ${step.description}`);
    }
  } finally {
    db.close();
  }
}

// ---------------------------------------------------------------------------------------------
// Legacy birth assertions are detected, never silently adopted as evidence.

function readBirth(root) {
  const b = readJson(toAbs(root, BIRTH_REL));
  return b && Number.isInteger(b.level) && b.level >= 0 ? b : null;
}

// ---------------------------------------------------------------------------------------------
// Pre-check (spec 4.6 step 1). Changes nothing.

function checkSavedPopulation(file, worldExists, declared, facts = {}) {
  // Load the reader only on the update path. Recovery and the startup guard
  // can also run with parts of the program still waiting to be restored.
  const { readSavedPopulationTraits } = require("./savedPopulation.js");
  const saved = readSavedPopulationTraits(file);
  if (!saved.ok) {
    throw new Refused(refusal(saved.code, `Cannot check the saved NPC population. ${saved.message}`,
      "Keep the current install and world in place and report this message before retrying."));
  }
  if (saved.worldExists !== worldExists) {
    throw new Refused(refusal("WORLD_CHANGED_DURING_UPDATE", "The world database appeared or disappeared during the update check.",
      "Keep the game and market servers stopped and run the update check again."));
  }
  facts.hadSavedPopulation = Boolean(saved.population);
  if (!saved.worldExists) return null;
  if (!saved.population) {
    // A SQLite world without population rows can still belong to an existing
    // LU world. Keep the prior conservative code-revision guard in that case.
    return declared.raised ? `This release raises the NPC population revision (${declared.from} -> ${declared.to}). ` +
      "A supported world-preserving population migration is required before updating this world." : null;
  }
  if (!Number.isSafeInteger(declared.to) || declared.to <= 0) {
    return "The release has no readable target NPC population revision for this saved population. Use an intact release.";
  }
  const actual = saved.population.populationRevision;
  if (actual !== declared.to) {
    return `The world has saved NPC population revision ${actual} and this release requires ${declared.to}. ` +
      "A supported world-preserving population migration is required before updating this world.";
  }
  const { actorCount, flightCount, territoryVersion } = saved.population;
  if (actorCount || flightCount) {
    const required = declared.territoryVersion;
    if (!Number.isSafeInteger(required) || required <= 0) {
      return "The release has no readable target corporate territory requirement for this saved population. Use an intact release.";
    }
    if (territoryVersion !== required) {
      const actualTerritory = territoryVersion === null ? "no saved corporate territory version"
        : `saved corporate territory version ${territoryVersion}`;
      return `The world has ${actualTerritory} and this release requires ${required}. ` +
        "A supported world-preserving population migration is required before updating this world.";
    }
  }
  return null;
}

// One-time offline adoption of an install written by a pre-protocol LU release (the owner's
// 261207.x line). PR #696's preserving update requires the INSTALLED program to carry the
// journal-aware writer admission (server/src/_secondary/luWriterStartGuard.js called from
// sqliteStore) and the INSTALLED market program to carry the writer-fence protocol. An install
// written by an older LU release has neither, so the first update onto this line would refuse
// LU_WORLD_WRITER_BASELINE_UNSUPPORTED. That same update replaces the whole program tree with one
// that has both, so a single offline adoption is safe when every fact below is proven. It never
// loosens the check for any other install and is named in the plan the operator confirms.
//  - full-tree LU install (the whole program is replaced), with a readable LU stamp;
//  - every server/market/maintenance/seed process from this folder is stopped (the caller has
//    already refused otherwise, and precheck runs again just before the first update write);
//  - the PACKAGE passes the world writer baseline and carries protocol-1 market fenced sources;
//  - the saved world's format is readable by this package (the caller refused otherwise);
//  - no unfinished LU update/restore journal exists (the run lock and state check refused it).
function legacyWriterAdoption({ pkg, installed, shape, worldBaseline, marketBaseline }) {
  if (worldBaseline.ok && (!marketBaseline || marketBaseline.ok)) return { ok: true, adopted: false };
  if (!shape || shape.adapter !== "full-tree") return { ok: false };
  if (!installed || installed.present !== true || !installed.stamp || !installed.stamp.luRelease) return { ok: false };
  if (!worldUpgrade.checkWriterBaseline(pkg).ok) return { ok: false };
  const marketAdopted = Boolean(marketBaseline && !marketBaseline.ok);
  if (marketAdopted) {
    const source = path.join(pkg, marketProgram.MARKET_DIR, "crates/market-common/src/store_fence.rs");
    if (!fs.existsSync(source) || !/WRITER_FENCE_PROTOCOL\s*:\s*u32\s*=\s*1/.test(fs.readFileSync(source, "utf8"))) return { ok: false };
  }
  return { ok: true, adopted: true, world: !worldBaseline.ok, market: marketAdopted };
}

// Dry run only. A port that answers refuses before anything is copied. Then every database the
// pre-check reads is copied; null = done, else the room that was missing (nothing is kept).
async function copyForDryRun(root, deps, options, inventory, stores) {
  const ports = await deps.inventory.checkServersStopped(root, { env: options.env, skipWorld: true });
  if (!ports.ok) {
    const first = ports.refusals[0];
    throw new Refused({ ...first, next: `${first.next} The dry run copied nothing.` });
  }
  const mains = inventory.entries.filter((e) => e.type === "file" && e.sqlite === "main").map((e) => toAbs(root, e.path));
  try {
    const space = await options.view.prepare([...stores, ...mains]);
    return space.ok ? null : space;
  } catch (error) {
    const changed = error.code === "DRY_RUN_STORE_CHANGED";
    throw new Refused(refusal(changed ? error.code : "DRY_RUN_COPY_FAILED", error.message,
      changed ? "Stop the server or tool that writes to the install, then run the dry run again."
        : "Check that the file can be read and the disk is healthy, then run the dry run again."));
  }
}

// What the rehearsal of the data steps adds to the first copies (a save conversion: about four
// times the world and three times the market in all).
function rehearsalBytes(pre) {
  const size = (file) => ["", "-wal"].reduce((sum, s) => sum + (file && fs.existsSync(file + s) ? fs.statSync(file + s).size : 0), 0);
  const times = pre.sharedConversion ? [3, 2] : [1, 1];
  return times[0] * size(pre.worldFile) + times[1] * size(pre.marketFile);
}

const spaceShort = (space) => `needs about ${sizeText(space.needed)}, the drive holding ${space.at} has ${sizeText(space.free)} free`;

// The world is played from another folder (_local/gameStore.root or the data variables): this tool would back up and
// raise the copy left in _local/gameStore, or make an empty world there, and say ok.
function refuseWorldElsewhere(root, inventory, again) {
  const found = require("../../server/src/_secondary/luWorldLevelGate").worldElsewhere(root, inventory.dataRootOverride, again);
  if (found) throw new Refused(refusal(found.code, found.message, found.next, { variables: inventory.dataRootOverride || null }));
}

// audit: "full" = whole-store damage+outbox audit of every main store; "outbox" = the cheap queued-operations probe only.
async function precheck(root, pkg, deps, options, notes, { audit = "full" } = {}) {
  if (!pkg || !fs.existsSync(pkg) || !fs.statSync(pkg).isDirectory()) {
    throw new Refused(refusal("PACKAGE_NOT_FOUND", `There is no package folder at ${pkg}.`, "Name the folder of the unpacked LU release."));
  }
  if (path.resolve(pkg) === path.resolve(root)) {
    throw new Refused(refusal("PACKAGE_IS_INSTALL", "The package and the install are the same folder.", "Run the tool from the new LU release with --install <your install>."));
  }
  const shape = deps.inventory.detectInstallShape(root);
  if (!shape.updateAllowed) {
    throw new Refused(shape.refusal || refusal("UNKNOWN_SHAPE", "This folder is not an LU install the tool can update.", "Run the tool on an install made by the LU installer."));
  }
  if (shape.adapter !== "full-tree") {
    throw new Refused(refusal("ADAPTER_NOT_READY", `This is a ${shape.shape} install; its update path is not built yet (package P6).`,
      "Back up with 'backup', then uninstall and install the new release as the install guide says."));
  }
  if (typeof process.getuid === "function" && process.getuid() === 0 && fs.statSync(root).uid !== 0) {
    throw new Refused(refusal("RUN_AS_ROOT", "The tool runs as root on an install owned by your user; files would end up owned by root.", "Run it again as the user who owns the install."));
  }

  // The inventory is pure file-system work, so it runs before the stopped check: FW5 piece A
  // (design sec 2.1) refuses a non-empty -journal (an unresolved rollback) with a clean code
  // BEFORE any store is opened - SQLite would otherwise try to play the journal back and fail
  // even the read-only stopped check with a cryptic error. P3 verdict note c: a caller that
  // skips P1's server check must refuse the data-root override itself; createBackup below runs
  // with skipChecks, so P5 refuses here whatever P1 said.
  const inventory = deps.inventory.buildInventory(root, {});
  refuseWorldElsewhere(root, inventory, "Run the update again.");
  if (inventory.preservationIssues && inventory.preservationIssues.length) {
    throw new Refused(refusal("PRESERVATION_INVENTORY_INCOMPLETE", "LU cannot preserve the complete save because some persistent data is linked, external or unreadable.",
      "Keep the existing world. Put every persistent store under a supported, fully backed-up install layout before updating.", inventory.preservationIssues));
  }
  const hotJournal = fastUpdate.journalRefusal(root, inventory);
  if (hotJournal) throw new Refused(hotJournal);

  // Every database open below goes through read(): the file itself in a real run, a private copy
  // outside the install in a dry run (dryRunView.js).
  const read = options.view ? options.view.read : (file) => file;
  const worldFile = toAbs(root, inventory.worldDatabase || "_local/gameStore/gamestore.sqlite");
  const marketFile = inventory.marketDatabase ? toAbs(root, inventory.marketDatabase) : null;
  // Dry run without room for the copies: every fact that needs a database is "not checked".
  const unchecked = options.view ? await copyForDryRun(root, deps, options, inventory, [worldFile, marketFile]) : null;
  if (!unchecked) {
    const servers = await deps.inventory.checkServersStopped(root, { env: options.env, ...(options.view ? { readFile: read } : {}) });
    if (!servers.ok) throw new Refused(servers.refusals[0]);
  }

  let installed;
  let pkgRead;
  try {
    installed = deps.stamp.readStamp(root);
    pkgRead = deps.stamp.readStamp(pkg);
  } catch (error) {
    throw new Refused(refusal("STAMP_UNREADABLE", error.message, "Repair or remove the broken config/lu-version.json named above."));
  }
  const pkgStamp = pkgRead.present ? pkgRead.stamp : null;
  const world = unchecked ? { exists: fs.existsSync(worldFile), level: 0, appliedSteps: [] }
    : worldFile ? deps.worldLevel.readWorldLevel(read(worldFile)) : { exists: false, level: 0, appliedSteps: [] };
  // Save FORMAT, next to the level: a package that does not know the world's shared-schema version
  // would be a downgrade, and older builds reset such a save quietly instead of refusing it.
  let formatRefusal = null;
  try {
    formatRefusal = worldFile && !unchecked ? require("./worldLevel.js").checkWorldFormat({ dbPath: read(worldFile), tree: pkg }) : null;
  } catch (error) {
    throw new Refused(refusal("WORLD_FORMAT_UNREADABLE", `The world's save format or the package's save format cannot be read: ${error.message}`,
      "Keep the current install and world in place; use an intact release."));
  }
  if (formatRefusal) {
    throw new Refused(refusal(formatRefusal.code, `This package cannot update this install. ${formatRefusal.message}`,
      "Use the LU release made for this world (the one that made the shared-schema save) or newer. To go back to an older version, restore a backup taken before the world was converted; never copy a converted save into an older install."));
  }

  let evejsMoved = false;
  let compat = deps.stamp.checkUpdateCompatibility({ installed, pkg: pkgStamp, worldLevel: world.level });
  if (!compat.ok && pkgStamp) {
    // A full-tree package carries the whole EveJS tree too, so it may also move EveJS forward
    // (an install of the previous EveJS version). P4's check knows only same-EveJS updates; ask it
    // again as if the install already ran the package's EveJS, and only when that is newer.
    const from = installed.liveEvejsVersion || installed.stamp.evejsVersion;
    const to = pkgStamp.evejsVersion;
    const consistent = pkgRead.liveEvejsVersion === to;
    if (from && to && from !== to && consistent && deps.stamp.compareVersions(from, to) === -1) {
      const again = deps.stamp.checkUpdateCompatibility({ installed, pkg: pkgStamp, worldLevel: world.level, liveEvejsVersion: to });
      if (again.ok) {
        compat = again;
        evejsMoved = true;
        notes.push(`EveJS ${from} is updated to EveJS ${to} together with LU.`);
      }
    }
  }
  if (pkgStamp && pkgRead.liveEvejsVersion && pkgRead.liveEvejsVersion !== pkgStamp.evejsVersion) {
    compat = { ...compat, ok: false, reasons: [...(compat.reasons || []), `The package's stamp says EveJS ${pkgStamp.evejsVersion}, its config/version.json says ${pkgRead.liveEvejsVersion}.`] };
  }
  if (pkgStamp && (shape.shape === "direct-deploy" || shape.shape === "launcher-package") && !/^[0-9a-f]{40}$/.test(String(pkgStamp.commit || ""))) {
    compat = { ...compat, ok: false, reasons: [...(compat.reasons || []), "The package's stamp has no exact 40-character commit, which the Linux launcher's receipts need."] };
  }
  if (!compat.ok) {
    throw new Refused(refusal("PACKAGE_INCOMPATIBLE", `This package cannot update this install. ${compat.reasons.join(" ")}`,
      "Use the LU release made for this install, or 'undo-update' / 'restore' to go back.", { reasons: compat.reasons }));
  }
  notes.push(...(compat.notes || []));

  let plan;
  try {
    plan = fullTree.planUpdate({ installRoot: root, packageRoot: pkg, managedFullTree: shape.shape === "full-install" });
  } catch (error) {
    throw new Refused(refusal(error.code === "POLICY_MISSING" ? "POLICY_MISSING" : "PLAN_FAILED", error.message, "Check that the install and the package are complete."));
  }
  const missingMarkers = (plan.policy.releaseMarkers || []).filter((rel) => !fs.existsSync(toAbs(pkg, rel)));
  if (missingMarkers.length) {
    throw new Refused(refusal("PACKAGE_NOT_A_RELEASE", `The package folder is not a complete release (missing ${missingMarkers.join(", ")}).`, "Unpack the whole LU release and name its top folder."));
  }
  if (plan.policy.raw && plan.policy.raw[standardMarket.POLICY_FLAG] === true) {
    const carry = standardMarket.verifyCarry(pkg);
    if (!carry.ok) {
      throw new Refused(refusal(carry.code, `The package is not a complete LU release: ${carry.message}`, "Use the whole LU release package (it carries the LU Standard Market file), or re-download it."));
    }
  }
  let steps;
  let marketSteps;
  try {
    steps = deps.worldLevel.loadSteps(toAbs(pkg, fullTree.MIGRATIONS_REL));
    marketSteps = loadMarketSteps(toAbs(pkg, fullTree.MARKET_STEPS_REL));
  } catch (error) {
    throw new Refused(refusal("PACKAGE_STEPS_BROKEN", `The package's migration steps cannot be loaded: ${error.message}`, "Use an intact copy of the release."));
  }
  const target = pkgStamp.worldDataLevel;
  const codeLevel = deps.worldLevel.codeWorldDataLevel(steps);
  if (target > codeLevel) {
    throw new Refused(refusal("PACKAGE_INCOMPATIBLE", `The package's stamp says world-data level ${target}, but its steps stop at ${codeLevel}.`, "Use an intact copy of the release."));
  }

  // New-world level (see readBirth): a world with no level table that was born at a level.
  const birth = readBirth(root);
  const adopt = Boolean(!unchecked && world.exists && birth && birth.level > 0 && !hasTable(read(worldFile), deps.worldLevel.WORLD_LEVEL_TABLE || "_lu_world_level"));
  const backupRoot = backupRootOf(deps, root);
  const pendingSteps = unchecked ? [] : steps.filter((s) => s.level > world.level && s.level <= target && !world.appliedSteps.includes(s.id));
  const pendingMarket = unchecked ? [] : pendingMarketSteps(marketFile && read(marketFile), marketSteps);
  if (adopt) throw new Refused(refusal("LEGACY_BIRTH_REQUIRES_REVIEW", "This world has only an older birth-level assertion, without migration evidence.", "Use a release with a named adoption migration; the updater will not stamp old data as migrated."));
  if (options.runSovereigntyReset) throw new Refused(refusal("DESTRUCTIVE_RESET_NOT_MIGRATION", "A sovereignty reset cannot run as part of a preserving update.", "Use a named preserving migration for this world."));

  const contract = worldContract.readCodeContract(pkg);
  const blockers = [];
  if (!contract) {
    blockers.push((!unchecked && checkSavedPopulation(read(worldFile), world.exists, plan.population)) || "The release has no authoritative saved-world contract.");
  } else if (!unchecked) {
    try {
      const migration = worldUpgrade.plan({ dbPath: read(worldFile), codeRoot: pkg, target: contract, steps, targetLevel: target });
      if (world.exists && migration.fresh && plan.population.raised) {
        const populationBlocker = checkSavedPopulation(read(worldFile), true, plan.population);
        if (populationBlocker) blockers.push(populationBlocker);
      }
    } catch (error) {
      if (error.code !== "LU_MIGRATION_PATH_UNSUPPORTED") throw error;
      blockers.push(error.message);
    }
  }
  // Read-only damage and outbox checks precede maintenance-owner metadata.
  if (!blockers.length && !unchecked) {
    for (const entry of inventory.entries) {
      if (entry.type !== "file" || entry.sqlite !== "main") continue;
      if (audit === "full") {
        const teller = createTeller({ log: options.log, everyMs: options.tellEveryMs });
        teller.step(`Checking ${path.basename(entry.path)}`);
        try { worldUpgrade.capture(read(toAbs(root, entry.path)), { exactRows: true, teller }); } finally { teller.stop(); }
      }
      else if (fs.existsSync(toAbs(root, entry.path))) worldUpgrade.probeOutbox(read(toAbs(root, entry.path)));
    }
  }
  const notices = [];
  // Writer admission (#696): the installed program must be journal-aware and the installed market
  // fenced. An older LU install is adopted once, offline, when the package replaces both.
  const worldBaseline = deps.checkWorldWriterBaseline(root);
  const marketBaseline = marketFile ? deps.checkWriterBaseline(root, { platform: options.platform }) : null;
  const writerAdoption = legacyWriterAdoption({ pkg, installed, shape, worldBaseline, marketBaseline });
  const failedBaseline = !worldBaseline.ok ? worldBaseline : (marketBaseline && !marketBaseline.ok ? marketBaseline : null);
  if (failedBaseline && !writerAdoption.ok) {
    throw new Refused(refusal(failedBaseline.code, failedBaseline.message, failedBaseline.next));
  }
  if (writerAdoption.adopted) {
    const which = [writerAdoption.world ? "world writer" : null, writerAdoption.market ? "market writer" : null]
      .filter(Boolean).join(" and ");
    notices.push(`One-time writer-baseline adoption: this install's ${which} predates LU's writer journal. ` +
      "Every LU and market process from this folder is stopped, this release replaces the whole program tree with the fenced " +
      "writers, and the pinned backup is taken before any change.");
  }
  const { sharedConversion, freshShared } = unchecked && world.exists ? { sharedConversion: null, freshShared: null }
    : savePreparationTarget(pkg, read(worldFile), world.exists);
  if (sharedConversion) {
    notices.push(`The LU updater converts this save to shared schema ${sharedConversion.schemaVersion} using the destination converter. ` +
      "It verifies the converted Game against the paired backup before installing it.");
  }
  // #514: stock Setup makes a missing moon composition pack; an update made with this tool does
  // the same after it commits (moonPack.js), with the release's generator and the install's data.
  const moonNeed = moonPack.needsPack(root, pkg);
  if (moonNeed.needed) {
    notices.push(`This install has no moon composition pack (${moonPack.PACK_REL}), so moon probes, refineries and the Metenox ` +
      "see no moon ores. After the update, EveJS's own generator makes it (about 100 MB, a few minutes); the world, the market " +
      "and the settings are not touched.");
  } else if (moonNeed.reason === "no-static-data") {
    notices.push(`This install has no moon composition pack (${moonPack.PACK_REL}), and it cannot be made here: ` +
      `${moonPack.reasonText(moonNeed.reason)}, then run '${moonPack.COMMAND}'.`);
  }
  if (plan.marketSourcesChanged || evejsMoved) {
    // Real-machine test 14 Nov: the installed market program does not fit the new sources. The
    // Linux launcher's build is also tied to the EveJS version, so an EveJS move needs one too.
    const why = plan.marketSourcesChanged ? "the market server's sources change, and the installed program does not fit them"
      : "the EveJS version changes, and the Linux launcher only starts a market program built for it";
    notices.push(`${MARKET_REBUILD_NOTICE}: ${why}. ${marketProgram.rebuildAdvice(root)}`);
  }
  if (plan.dependencyChanged) notices.push(`Server packages changed (${plan.dependencyFiles.join(", ")}); they are reinstalled with npm ci.`);
  if (shape.shape === "integrated-lu") notices.push("The integrated-LU install record is not rewritten by this tool; the Linux installer may ask to verify the install.");
  if (plan.localProfileUnknown && plan.localProfileUnknown.length) {
    notices.push(`evejs.config.x-eve.local.json is kept as it is, but the new version does not know these settings in it: ` +
      `${plan.localProfileUnknown.join(", ")}. The server ignores retired ones and refuses to start on any other; remove them after the update.`);
  }
  if (!plan.hadInstalledFiles) notices.push("First update here: files no release recorded are judged by folder; the next update uses an exact list.");

  const modulesBytes = plan.dependencyChanged ? NODE_MODULE_DIRS.reduce((sum, d) => sum + dirSize(toAbs(root, d ? `${d}/node_modules` : "node_modules")), 0) : 0;
  const disk = deps.inventory.checkDiskSpace({
    installRoot: root,
    backupRoot,
    neededBytes: inventory.totals.neededBytes + plan.saveBytes,
    installNeededBytes: plan.writeBytes + modulesBytes,
    ...(options.view ? { statfs: options.view.statfs } : {}),
  });
  if (!disk.ok) throw new Refused(disk.refusals[0]);

  return { unchecked, shape, inventory, plan, installed, pkgStamp, compat, worldFile, marketFile, world, steps, target, pendingSteps,
    pendingMarket, marketSteps, contract, blockers, notices, writerBaselineAdoption: writerAdoption.adopted ? writerAdoption : null,
    // The installed market program is missing or not verified for this folder (never built, plain cargo
    // build, folder copied or moved): the release's ready-built one is used if this system can run it.
    marketUnverified: Boolean(marketBaseline && (!marketBaseline.ok || marketBaseline.state === "build-before-serve")),
    backupRoot, sharedConversion, freshShared, read,
    installNeededBytes: plan.writeBytes + modulesBytes, moonPack: moonNeed.needed };
}

function summarize(pre) {
  const p = pre.plan;
  return {
    from: { luRelease: pre.installed.stamp.luRelease, bundle: pre.installed.stamp.bundle, evejsVersion: pre.installed.liveEvejsVersion },
    to: { luRelease: pre.pkgStamp.luRelease, bundle: pre.pkgStamp.bundle, evejsVersion: pre.pkgStamp.evejsVersion, worldDataLevel: pre.target },
    shape: pre.shape.shape,
    action: pre.compat.action,
    added: p.added,
    changed: p.changed,
    carried: p.carried,
    carryDetails: p.carryDetails || [],
    removed: p.removed,
    keptMine: p.keptMine,
    leftAlone: p.leftAlone,
    unchanged: p.unchanged,
    dependencyChanged: p.dependencyChanged,
    marketSourcesChanged: Boolean(p.marketSourcesChanged),
    worldSteps: pre.pendingSteps.map((s) => `${s.id} (level ${s.level}): ${s.description}`),
    marketSteps: pre.pendingMarket.map((s) => `${s.id}: ${s.description}`),
    newWorldLevelAdopted: null,
    sharedSchemaConversion: pre.sharedConversion?.schemaVersion ?? null,
  };
}

// fw5 piece D (fix round 1): the plan hash binds what will actually be written: the summary, the
// package stamp (commit included) and, per planned file, the sha256 of the release's bytes
// (the same bytes fullTree's plan compares to decide add / replace / carry).
function planBinding(pre) {
  const files = (pre.plan.files || []).map((f) => {
    const from = f.from || f.path;
    let sha = null;
    try { sha = sha256File(path.join(pre.plan.packageRoot, ...String(from).split("/"))); } catch { /* missing = null, changes the hash */ }
    return { path: f.path, from, action: f.action, sha256: sha };
  });
  return { summary: summarize(pre), stamp: pre.pkgStamp, files };
}

function planHash(pre) {
  return sha256Text(JSON.stringify(canonicalJson(planBinding(pre))));
}

function planLines(summary, blockers, notices, unchecked = false) {
  const steps = (list) => (unchecked ? "not checked in a dry run" : list.length ? list.join("; ") : "none");
  const lines = [
    `Update LU ${summary.from.luRelease || "(no stamp, bundle 0)"} -> LU ${summary.to.luRelease} (bundle ${summary.to.bundle}), EveJS ${summary.from.evejsVersion} -> ${summary.to.evejsVersion}.`,
    `  New files: ${summary.added.length}. Changed: ${summary.changed.length}. Unchanged: ${summary.unchanged}. No longer shipped, removed: ${summary.removed.length}.`,
    `  Your settings kept: ${summary.keptMine.length}. Settings carried over (your values kept, new keys added): ${summary.carried.length}.`,
    ...summary.carryDetails.flatMap((d) => fullTree.carryLines(d)).map((line) => `    ${line}`),
    `  Not part of a release, left where they are: ${summary.leftAlone.length}.`,
    `  World steps: ${steps(summary.worldSteps)}. Market steps: ${steps(summary.marketSteps)}.`,
    "  The market (orders, stock, prices, wallets) is kept. Everything is backed up first.",
  ];
  for (const b of blockers) lines.push(`  BLOCKER: ${b}`);
  for (const n of notices) lines.push(`  Note: ${n}`);
  return lines;
}

// ---------------------------------------------------------------------------------------------
// Pre-built market binary (fw5 designer ruling R3, 15 Dec)

// An update that ships a pre-built market binary (piece G) records
// { digest, dir, created, oldBinary, oldReceipt } in the backup's program receipt and in the
// run state BEFORE it creates the digest build. Undo and recover put the old binary and receipt
// back with the other program files and then remove that build. G owns the removing function:
// it is taken from deps when injected, else from ./prebuiltMarket.js.
function prebuiltMarketUndoOf(deps) {
  if (deps && deps.prebuiltMarket && typeof deps.prebuiltMarket.undoPrebuiltMarket === "function") {
    return deps.prebuiltMarket.undoPrebuiltMarket;
  }
  return prebuiltMarketModule.undoPrebuiltMarket;
}

// Best effort by design: the program files are already back when this runs, so a failure leaves
// an unused build folder behind, named as a warning, never a failed undo. Idempotent on the G
// side, so undo and a later recover can both run it.
function undoPrebuiltMarketOf(deps, root, record, warnings, log = () => {}) {
  if (!record || typeof record !== "object") return;
  const undo = prebuiltMarketUndoOf(deps);
  try {
    undo(root, record);
  } catch (error) {
    const line = `Could not remove the pre-built Market build of the undone update: ${error.message}`;
    warnings.push(line);
    log(line);
  }
}

// ---------------------------------------------------------------------------------------------
// program/ (pre-update backup, P5's part)

function saveProgram(root, backupPath, plan, meta) {
  const dir = path.join(backupPath, PROGRAM_DIR);
  const files = [];
  for (const rel of plan.save) {
    const from = toAbs(root, rel);
    const st = fs.lstatSync(from);
    if (!st.isFile()) continue;
    const to = toAbs(dir, rel);
    fs.mkdirSync(path.dirname(to), { recursive: true });
    fs.copyFileSync(from, to);
    files.push({ path: rel, size: st.size, mode: st.mode & 0o777, sha256: sha256File(to) });
  }
  const program = { format: 1, createdAt: new Date().toISOString(), ...meta, files, created: [], modules: [], committed: false };
  // Written last: without it the program part is never trusted.
  writeJson(path.join(backupPath, PROGRAM_FILE), program);
  return program;
}

function readProgram(backupPath) {
  return readJson(path.join(backupPath, PROGRAM_FILE));
}

function updateProgram(backupPath, patch) {
  const p = readProgram(backupPath);
  if (!p) return false;
  writeJson(path.join(backupPath, PROGRAM_FILE), { ...p, ...patch });
  return true;
}

// ---------------------------------------------------------------------------------------------
// Rollback / forward undo, from the state file alone (idempotent)

function putBack(root, st, onStep = () => {}) {
  const backupPath = st.backupPath;
  const program = readProgram(backupPath);
  if (!program) throw new Error(`The program part of ${backupPath} is missing (${PROGRAM_FILE}).`);
  const saved = new Set(program.files.map((f) => key(f.path)));

  // Everything but the guard group first, then modules and data, and the guard group last (in
  // the reverse of the order it went in), so the guard keeps refusing until all else is back.
  const isGuard = (rel) => guardRank(rel) < GUARD_FIRST.length;
  const restoreFiles = (list) => {
    for (const f of list) {
      const src = toAbs(path.join(backupPath, PROGRAM_DIR), f.path);
      if (!fs.existsSync(src) || sha256File(src) !== f.sha256) throw new Error(`The saved program file ${f.path} is missing or damaged in ${backupPath}.`);
      const dest = toAbs(root, f.path);
      if (fs.existsSync(dest) && sha256File(dest) === f.sha256) continue;
      placeFile(dest, { source: src, mode: f.mode });
    }
  };
  const deleteCreated = (list) => {
    for (const rel of list) {
      if (saved.has(key(rel))) continue;
      fs.rmSync(toAbs(root, rel), { force: true });
      pruneEmptyParents(root, rel);
    }
  };
  const created = st.created || [];

  onStep("rollback-program", {});
  restoreFiles(program.files.filter((f) => !isGuard(f.path)));
  // A copy cut off half-way leaves its temp file beside the target.
  for (const rel of [...program.files.map((f) => f.path), ...created]) fs.rmSync(`${toAbs(root, rel)}.lu-update-new`, { force: true });
  deleteCreated(created.filter((rel) => !isGuard(rel)));

  onStep("rollback-modules", {});
  for (const m of st.modulesAside || []) {
    if (!NODE_MODULE_DIRS.includes(m.dir)) throw new Error("Unexpected node_modules directory in the recovery journal.");
    const dest = toAbs(root, m.dir ? `${m.dir}/node_modules` : "node_modules");
    if (m.created) {
      fs.rmSync(dest, { recursive: true, force: true });
      continue;
    }
    if (!m.aside || !fs.existsSync(m.aside)) continue; // already back
    fs.rmSync(dest, { recursive: true, force: true });
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    renameRetry(m.aside, dest);
  }

  onStep("rollback-data", {});
  for (const rel of st.dataTouched || []) {
    const copy = toAbs(path.join(backupPath, "data"), rel);
    const dest = toAbs(root, rel);
    if (fs.existsSync(copy)) {
      placeFile(dest, { source: copy });
      for (const s of SIDECARS) fs.rmSync(`${dest}${s}`, { force: true });
    } else {
      removeWithSidecars(dest);
    }
  }

  // Undo carries these preferences in its durable continuation, so a crash
  // between the data restore and program restore cannot revert the operator's
  // current backup-folder choice. Only the fixed declared paths are accepted.
  for (const kept of st.operatorKeep || []) {
    if (!OPERATOR_KEEP_ON_UNDO.includes(kept.path)) throw new Error("Unexpected operator preference in undo continuation.");
    const file = toAbs(root, kept.path);
    if (!kept.exists) { fs.rmSync(file, { force: true }); continue; }
    const bytes = Buffer.from(kept.base64 || "", "base64");
    if (crypto.createHash("sha256").update(bytes).digest("hex") !== kept.sha256) throw new Error("The saved operator preference is damaged.");
    placeFile(file, { text: bytes });
  }
  onStep("rollback-guard", {});
  const reverse = (list, pathOf) => guardFirst(list, pathOf).reverse();
  restoreFiles(reverse(program.files.filter((f) => isGuard(f.path)), (f) => f.path));
  deleteCreated(reverse(created.filter(isGuard), (rel) => rel));
}

function releaseLeftoverLease(deps, st, warnings) {
  for (const fence of st.storeFences || []) {
    if (!fence.path || !fence.instanceId || !fs.existsSync(fence.path)) continue;
    try { deps.backup.releaseLeaseRow(fence.path, fence.instanceId); }
    catch (error) { warnings.push(`The maintenance fence for ${fence.path} could not be released: ${error.message}`); }
  }
  if (!st.leaseInstanceId || !st.worldFile || typeof deps.backup.releaseLeaseRow !== "function") return;
  try {
    if (fs.existsSync(st.worldFile)) deps.backup.releaseLeaseRow(st.worldFile, st.leaseInstanceId);
  } catch (error) {
    warnings.push(`The update's maintenance lease could not be released (${error.message}); it ends by itself within 10 minutes.`);
  }
}

// ---------------------------------------------------------------------------------------------
// update

// The plan's market notes follow from the class: nothing to rebuild when the release's program goes in,
// and the build path when the folder has no verified program and the release's cannot be used.
// launcherWarning: prebuiltMarket.launcherNameWarning's words, or null.
function marketNotices(pre, classified, root, platform, launcherWarning, dryRun = false) {
  if (classified.prebuilt.market) {
    pre.notices = pre.notices.filter((n) => !n.startsWith(MARKET_REBUILD_NOTICE));
    pre.notices.push((dryRun
      ? "The update will install the ready-built market program from the release for this folder"
      : "The ready-built market program from the release is installed for this folder") +
      (launcherWarning ? "." : "; you do not need to build it."));
  } else if (pre.marketUnverified && !pre.notices.some((n) => n.startsWith(MARKET_REBUILD_NOTICE))) {
    const why = classified.prebuilt.marketProblem;
    pre.notices.push(`The market program in this folder is not built and verified for it${why ? `, and the release's ready-built one cannot be used (${why})` : ""}. ` +
      marketProgram.rebuildAdvice(root, platform));
  }
  if (launcherWarning) pre.notices.push(launcherWarning);
}

/**
 * Update a full LU install from an unpacked release folder.
 *
 * options:
 *   yes            skip the question (scripts); otherwise options.confirm(lines, summary) must say true
 *   confirm        async (lines, summary) -> boolean
 *   dryRun         pre-check and plan only; nothing is changed
 *   label          free text for the pre-update backup
 *   deps           { inventory, backup, restore, state, stamp, worldLevel, runNpmCi }
 *   env            environment for P1's data-root check (default process.env)
 *   now            Date for the backup's name
 *   log(line)      progress lines (also written to update.log in the backup folder)
 *   expectPlan     sha256 of the plan JSON (canonical form): refuse PLAN_CHANGED when this update's
 *                  plan is not the approved one, both before confirmation and again at write time
 *                  (fw5 piece D; stronger than PACKAGE_CHANGED, which checks only stamps and steps)
 *   onStep(step, info)   "checked", "backed-up", "program-saved", "apply-file" ({ path, index, total }),
 *                  "applied", "dependencies", "migrated", "verify", "verified", "committed".
 *                  info carries { ms } of the step just completed (fw5 piece D step timer).
 *                  A throw is a failure at that step (tests inject failures this way).
 *   onRollbackStep(step) "rollback-program", "rollback-modules", "rollback-data" (tests)
 *   simulateCrashAt(step, info) -> true   tests only: stop dead, like a power cut
 *
 * Returns { ok: true, dryRun?, plan, planSha256, steps: [{ step, ms }], wallMs, lines, blockers, notices, notes,
 *          backup, stamp, pruned, warnings, refusals: [] }
 *      or { ok: false, refusals: [Refusal], warnings, crashed?, steps?, wallMs? }.
 * steps[] carries one { step, ms } per step marker (apply-file once per file), closed by a "finished"
 * tail, so the ms values sum to wallMs; the same table is logged as one "Steps:" line (piece D).
 * Refusal codes: MODULES_MISSING, RUN_IN_PROGRESS, RUN_UNFINISHED, PACKAGE_NOT_FOUND, PACKAGE_IS_INSTALL,
 * PACKAGE_NOT_A_RELEASE, PACKAGE_INCOMPATIBLE, PACKAGE_STEPS_BROKEN, STAMP_UNREADABLE, POLICY_MISSING,
 * PLAN_FAILED, PLAN_CHANGED (the --expect-plan hash does not match this plan), ADAPTER_NOT_READY,
 * RUN_AS_ROOT, DATA_ROOT_OVERRIDE, MIGRATION_DRY_RUN_FAILED, MIGRATION_BLOCKED, CANCELLED,
 * BACKUP_FAILED / any P2 refusal, BACKUP_UNVERIFIED, any P1 refusal (GIT_CHECKOUT_NO_UPDATE,
 * NO_LU_INSTALLED, UNKNOWN_SHAPE, SERVER_PORT_OPEN, MARKET_PORT_OPEN, LEASE_ACTIVE, LOW_DISK_*),
 * UPDATE_FAILED (rolled back, nothing changed), UPDATE_ROLLBACK_FAILED (nothingChanged: false; run recover).
 */
async function updateInstall(installRoot, packageRoot, options = {}) {
  const root = path.resolve(installRoot);
  const pkg = packageRoot ? path.resolve(packageRoot) : null;
  const warnings = [];
  const notes = [];
  const logLines = [];
  const log = (line) => {
    logLines.push(`${new Date().toISOString()} ${line}`);
    if (typeof options.log === "function") options.log(line);
  };
  // Details for update.log only; the screen gets the plain message (spec: no stack traces on screen).
  const logOnly = (line) => logLines.push(`${new Date().toISOString()} ${line}`);
  const onStep = typeof options.onStep === "function" ? options.onStep : () => {};
  const crashAt = typeof options.simulateCrashAt === "function" ? options.simulateCrashAt : () => false;
  let current = "pre-check";

  // fw5 piece D: the step timer. Every at() marker closes one timed segment (the work since the
  // previous marker), so steps[].ms telescopes to the run's wall time; the "finished" tail closes
  // the segment after the last marker. onStep receives the segment's ms ({ ...info, ms }).
  // The timer is name-agnostic; the fast class (fw5 sec 3, interface ruling R2) adds the markers
  // "node-modules" (piece F, step 4b) and "market-binary" (piece G, step 4c) through this same at().
  const startedWallMs = Date.now();
  const startedAtIso = new Date(startedWallMs).toISOString();
  let lastMarkMs = startedWallMs;
  const stepsTimed = [];
  let planSha256 = null;
  const finishTimings = () => {
    stepsTimed.push({ step: "finished", ms: Date.now() - lastMarkMs });
    lastMarkMs = Date.now();
    return { steps: stepsTimed.slice(), wallMs: Date.now() - startedWallMs };
  };
  const timingLine = (entries) => {
    const byName = new Map();
    for (const e of entries) {
      const cur = byName.get(e.step) || { ms: 0, n: 0 };
      cur.ms += e.ms;
      cur.n += 1;
      byName.set(e.step, cur);
    }
    return [...byName].map(([name, { ms, n }]) => `${name}${n > 1 ? ` x${n}` : ""} ${ms} ms`).join(", ");
  };
  // fw5 piece D: the progress file (_backup/lu-data/.lu-update-progress.json), rewritten atomically
  // on every marker and phase change, removed when the run exits. Advisory only: a write that
  // fails never fails the update.
  const writeProgress = (extra = {}) => {
    if (options.dryRun) return; // a dry run writes nothing into the target folder
    try {
      deps.progress.write(root, {
        op: "update", dryRun: Boolean(options.dryRun),
        phase: (st && st.phase) || (options.dryRun ? "dry-run" : current),
        step: current, startedAt: startedAtIso, updatedTs: new Date().toISOString(),
        ...(planSha256 ? { planSha256 } : {}), ...(backupPath ? { backup: backupPath } : {}),
        steps: stepsTimed.slice(), ...extra,
      });
    } catch { /* best effort: the progress file never fails an update */ }
  };

  const at = (step, info) => {
    current = step;
    if (crashAt(step, info)) throw new SimulatedCrash(step);
    const now = Date.now();
    const ms = now - lastMarkMs;
    stepsTimed.push({ step, ms });
    lastMarkMs = now;
    writeProgress({ stepInfo: info });
    onStep(step, { ...info, ms });
  };
  // The --expect-plan check runs against the plan the run will execute, both when the plan is first
  // built and again after the write-time recheck (below), so the approved plan is the plan applied.
  const expectPlan = typeof options.expectPlan === "string" ? options.expectPlan.trim().toLowerCase() : null;

  const { deps, missing } = resolveDeps(options.deps);
  if (missing.length) {
    return refused(refusal("MODULES_MISSING", `This copy of the update tool is incomplete (missing ${missing.join(", ")}).`,
      "Run the tool from a complete LU release."));
  }
  // A dry run only reads the run lock: taking it would write into the target folder.
  const lock = options.dryRun ? peekRunLock(deps, root) : deps.backup.acquireRunLock(root, { command: "update" });
  if (!lock.ok) return { ...lock, warnings };
  const sweptNotes = sweepLeftovers(root);
  const view = options.dryRun ? createDryRunView(root, { backupRoot: backupRootOf(deps, root) }) : null;

  let lease = null;
  let marketLease = null;
  const fences = [];
  let heartbeat = null;
  let teller = null;
  const times = options.lockTimes;
  let st = null; // the state file's content once written
  let backupPath = null;
  let crashed = false;
  let committed = false;
  let preparedWorld = null;
  const writeState = (patch) => {
    st = deps.state.writeState(root, { ...(st || {}), ...patch });
    writeProgress();
  };
  // Before the update writes a file that did not exist and is not saved in program/, record it,
  // so a rollback (or recover after a power cut) deletes it.
  const track = (rel) => {
    if (fs.existsSync(toAbs(root, rel)) || (st.created || []).some((r) => key(r) === key(rel))) return;
    writeState({ created: [...(st.created || []), rel] });
  };

  // Piece D: the progress file exists from the moment the run holds the lock (a watcher never has
  // to poll for its first appearance) and is removed in the finally below on every exit.
  writeProgress();

  try {
    const unfinished = deps.state.readState(root);
    if (unfinished) {
      throw new Refused(refusal("RUN_UNFINISHED", `An earlier ${unfinished.op || "restore or update"} on this install did not finish.`,
        `${recoverHint(root, unfinished)} to finish it, then try again.`, { state: unfinished }));
    }
    const waiting = updateBackups(deps, root, (p) => !p.undone && (!p.confirmed || p.confirmationCleanupPending))[0];
    if (waiting) {
      throw new Refused(refusal("PREVIOUS_UPDATE_PENDING", `Update ${waiting.name} is still waiting for verified Game startup.`,
        `Run '${CLI} confirm-update' after startup, or '${CLI} undo-update' to revert it before updating again.`));
    }
    if (hasPendingStartup(root)) {
      throw new Refused(refusal("STARTUP_REQUEST_MISMATCH", "A Game startup request exists without a matching pending backup.",
        "Keep the existing save and backups in place. Resolve the pending update before trying again."));
    }
    let pre = await precheck(root, pkg, deps, view ? { ...options, view } : options, notes, { audit: "outbox" });
    const summary = summarize(pre);
    // A backup an earlier cut-off update left pinned (finding F1): named now, unpinned at the end.
    for (const b of leftoverPins(deps, root)) {
      pre.notices.push(`The backup ${b.name} (${sizeText(b.sizeBytes)}) is still pinned by an update or undo that did not finish. ` +
        "This update unpins it when it finishes; the keep rule then counts it.");
    }
    // FW5 piece A (design sec 2.1): pick the update class and show it in the plan. The fast
    // class never writes the world or the market; anything else runs today's full path below.
    const classified = fastUpdate.fastClass(pre, { deps, installRoot: root });
    if (classified.refusal) throw new Refused(classified.refusal);
    // Asked once, before any write: the market step writes the record this looks at.
    const launcherWarning = prebuiltMarketModule.launcherNameWarning({ installRoot: root, packageRoot: pkg, platform: options.platform });
    if (launcherWarning) warnings.push(launcherWarning);
    marketNotices(pre, classified, root, options.platform, launcherWarning, options.dryRun);
    const lines = planLines(summary, pre.blockers, pre.notices, Boolean(pre.unchecked));
    lines.push(...sweptNotes);
    // Owner rule: the plan shows the backup folder's size and the free space before the question.
    lines.push(...spaceLines(deps, root, { backupRoot: pre.backupRoot, comingKind: "pre-update", ...(view ? { freeBytes: view.freeBytes } : {}) }));
    lines.push(classified.line);
    // fw5 sec 2.5: `update --require-fast` is the hot-apply case: refuse (nothing written) unless
    // the update is of the fast class, so a "small fix" cannot silently become a 30-minute full run.
    if (options.requireFast && !classified.fast && !classified.unknown) {
      throw new Refused(refusal("FAST_REQUIRED",
        `--require-fast: this update is not a fast-class update (${classified.reasons.join("; ")}).`,
        "Run the update without --require-fast (the full path), or use a release that only changes program files.",
        { reasons: classified.reasons }));
    }
    // fw5 piece D: the plan's hash. A kit or launcher passes it back with --expect-plan, and the
    // run refuses PLAN_CHANGED unless the plan it executes hashes to exactly this value.
    // The hash binds the world and market steps, so an unchecked dry run has none to offer.
    planSha256 = pre.unchecked ? null : planHash(pre);
    lines.push(planSha256
      ? `  Plan hash ${planSha256} (--expect-plan runs exactly this plan: file list, file contents and package stamp).`
      : "  Plan hash: not checked in a dry run.");
    at("checked", {});
    if (expectPlan && planSha256 && expectPlan !== planSha256) {
      throw new Refused(refusal("PLAN_CHANGED",
        `This update's plan is not the one you approved with --expect-plan (approved ${expectPlan}, this update's plan ${planSha256}).`,
        "Run the dry run again for the plan hash it prints now, or run the update without --expect-plan.",
        { planSha256, expectPlan }));
    }
    // --yes and --dry-run must both honor declared migration blockers. Keep the plan
    // available to callers, but stop before confirmation, maintenance or any update writes.
    if (pre.blockers.length) {
      return refused(refusal("MIGRATION_BLOCKED",
        `This update is blocked for the existing world: ${pre.blockers.join(" ")}`,
        "Keep using the installed version until a supported world-preserving migration is available; include these blockers in your report.",
        { blockers: pre.blockers }), {
        dryRun: Boolean(options.dryRun), plan: summary, planSha256, lines, blockers: pre.blockers,
        notices: pre.notices, notes, warnings, ...finishTimings(),
      });
    }
    if (options.dryRun) {
      const done = (extra) => ({ ok: true, dryRun: true, plan: summary, planSha256, lines, blockers: pre.blockers, notices: pre.notices,
        notes, warnings, ...extra, refusals: [], ...finishTimings() });
      if (pre.unchecked) {
        lines.push("  Dry run: there is not enough free space for a private copy of the databases (" +
          `${spaceShort(pre.unchecked)}). Not checked in a dry run: whether the world is marked in use, world and market steps, ` +
          "save format and conversion, saved-data blockers and queued writes, the update class, the damage check of the stores " +
          "and the backup itself. The real update checks all of this.");
        return done({ unchecked: true });
      }
      pre.scratchDir = view.dir();
      // F1: files-only update -> plan-only dry-run (read-only trial, no 3 GB copy, no data rehearsal).
      const filesOnly = !pre.pendingSteps.length && !pre.pendingMarket.length && !pre.sharedConversion && !pre.freshShared &&
        !pre.writerBaselineAdoption && Boolean(pre.worldFile);
      const trialFailed = (error) => new Refused(refusal("MIGRATION_DRY_RUN_FAILED", `A trial run of the data steps failed: ${error.message}`,
        "Keep the installed save and report the migration error to LU."));
      let trialed = false;
      if (filesOnly) {
        try { trialed = worldUpgrade.filesOnlyTrial({ dbPath: pre.read(pre.worldFile), target: pre.contract }); }
        catch (error) { throw trialFailed(error); }
      }
      let noRoom = null;
      if (!trialed) {
        const space = view.room(rehearsalBytes(pre));
        if (!space.ok) noRoom = `not enough free space: ${spaceShort(space)}`;
        else {
          teller = createTeller({ log, everyMs: options.tellEveryMs });
          teller.step("Trying the change on a copy");
          try {
            preparedWorld = await prepareGameStore(pre, deps);
            try { await rehearse(pre, null, deps, preparedWorld, { teller }); }
            catch (error) { throw trialFailed(error); }
          } catch (error) {
            if (!isNoRoom(error)) throw error;
            noRoom = "the disk filled up during the trial";
          }
        }
      }
      // Which damage check the real run makes depends on the class.
      lines.push("  Dry run: databases were read from private copies outside the install. " + (classified.fast
        ? "Not checked in a dry run: the backup itself and the quick check of the stores (both run after you confirm; " +
          "a fast update runs no full damage audit)."
        : "Not checked in a dry run: the full damage audit of every store and the backup itself (both run after you confirm)."));
      if (noRoom) lines.push(`  The trial run of the data steps: not checked in a dry run (${noRoom}).`);
      return done(preparedWorld?.receipt ? { sharedSchemaConversion: preparedWorld.receipt } : {});
    }
    if (!classified.fast) lines.push(updateTime(root, pre));
    if (!options.yes) {
      const yes = typeof options.confirm === "function" ? await options.confirm(lines, summary) : false;
      if (!yes) throw new Refused(refusal("CANCELLED", "The update was cancelled.", "Run it again and answer y to go ahead."));
    }
    lines.forEach(log);

    // FW5 piece A (design sec 2.2): the fast class runs its own flow from here (byte snapshot,
    // apply, data identity, W1/W2); the run lock and this function's finally still hold.
    if (classified.fast) {
      return await fastUpdate.runFastUpdate({ root, pkg, pre, classified, options, deps, notes, warnings, log, logLines,
        timer: { SimulatedCrash, at, finishTimings, timingLine, planHash, planSha256, expectPlan } });
    }

    // Close writer admission before inventory/fence acquisition too. A missing
    // database must not appear after inventory and escape this operation's
    // fences. Preparing has changed no gameplay/program state and is recoverable
    // without a program backup if the process stops here.
    writeState({ op: "update", phase: "preparing", startedAt: new Date().toISOString(), installRoot: root, packageRoot: pkg,
      backupPath: null, worldFile: pre.worldFile, storeFences: [], dataTouched: [], created: [], modulesAside: [],
      writerBaselineAdoption: pre.writerBaselineAdoption || null });
    at("preparing", {});
    const rechecked = await precheck(root, pkg, deps, options, notes);
    if (JSON.stringify(rechecked.pkgStamp) !== JSON.stringify(pre.pkgStamp) ||
        JSON.stringify(stepPins(rechecked.steps)) !== JSON.stringify(stepPins(pre.steps)) ||
        JSON.stringify(stepPins(rechecked.marketSteps)) !== JSON.stringify(stepPins(pre.marketSteps))) {
      throw new Refused(refusal("PACKAGE_CHANGED", "The target release changed after confirmation.", "Review the intact release and run update again."));
    }
    pre = rechecked;
    marketNotices(pre, classified, root, options.platform, launcherWarning);
    if (pre.blockers.length) {
      throw new Refused(refusal("MIGRATION_BLOCKED", pre.blockers.join(" "),
        "Keep using the installed version until a supported world-preserving migration is available."));
    }
    // fw5 piece D: bind the approved plan at write time. PACKAGE_CHANGED above compares the stamps
    // and step pins only; a release whose file list changed after approval (same stamp, same steps)
    // is caught here, before the lease, the backup or any write.
    if (expectPlan) {
      const recheckedSha = planHash(pre);
      if (recheckedSha !== expectPlan) {
        throw new Refused(refusal("PLAN_CHANGED",
          `The target release changed after approval: its plan is no longer the approved one (approved ${expectPlan}, now ${recheckedSha}).`,
          "Review the release folder, then run the update again with the plan hash it prints now.",
          { planSha256: recheckedSha, expectPlan }));
      }
    }

    // 3. Backup (P2), verified, pinned.
    if (pre.worldFile && fs.existsSync(pre.worldFile)) {
      lease = deps.backup.acquireMaintenanceLease(pre.worldFile, times?.leaseMs ? { leaseMs: times.leaseMs } : {});
      if (lease && lease.ok === false) throw new Refused(lease.refusals[0]);
      if (lease) fences.push(lease);
    }
    if (pre.marketFile && fs.existsSync(pre.marketFile)) { marketLease = acquireFence(pre.marketFile, times); fences.push(marketLease); }
    const otherStores = fenceOtherStores(root, pre.inventory, [pre.worldFile, pre.marketFile], fences, times);
    writeState({ leaseInstanceId: lease?.instanceId || null, storeFences: fences.map(f => ({ path: f.path || f.worldFile, instanceId: f.instanceId })) });
    heartbeat = keepFences(fences, times);
    heartbeat.assert();
    teller = createTeller({ log, steps: 7, everyMs: options.tellEveryMs });
    teller.step("Reading the saved world as it is now");
    const stores = { marketFile: pre.marketFile, marketLease, otherStores, pendingMarket: pre.pendingMarket, keeper: heartbeat };
    const before = readBefore({ ...stores, worldFile: pre.worldFile, lease, raised: pre.pendingSteps, teller });
    teller.step("Making the backup");
    const made = await deps.backup.createBackup(root, {
      kind: "pre-update", pinned: true, label: options.label || `before LU ${pre.pkgStamp.luRelease}`,
      runLock: lock, lease, leases: fences, ignoreState: true, skipChecks: true, prune: false, now: options.now, deps: inventoryDeps(deps),
      keeper: heartbeat, teller,
    });
    if (!made.ok) throw new Refused(made.refusals[0]);
    backupPath = made.backup.path;
    writeState({ backupPath, backup: made.backup.name });
    teller.step("Checking the backup");
    const verified = await deps.backup.verifyBackup(backupPath, { checkedBefore: true });
    if (!verified.ok) {
      throw new Refused(refusal("BACKUP_UNVERIFIED", `The pre-update backup ${made.backup.name} did not verify, so nothing was updated.`,
        "Check the disk, then run the update again.", { backup: backupPath, problems: verified.problems }));
    }
    log(`Backed up to ${backupPath}.`);
    heartbeat.assert();
    // Re-plan against the fenced save and rehearse both stores from this SAME
    // verified backup. Facts gathered before a confirmation are not evidence.
    worldUpgrade.plan({ dbPath: pre.worldFile, codeRoot: pkg, target: pre.contract, steps: pre.steps, targetLevel: pre.target });
    teller.step("Trying the change on a copy");
    preparedWorld = await prepareGameStore(pre, deps, path.join(backupPath, "data"), heartbeat);
    if (preparedWorld) {
      const space = deps.inventory.checkDiskSpace({ installRoot: root, backupRoot: pre.backupRoot, neededBytes: 0,
        installNeededBytes: pre.installNeededBytes + fs.statSync(preparedWorld.file).size });
      if (!space.ok) throw new Refused(space.refusals[0]);
    }
    await rehearse(pre, backupPath, deps, preparedWorld, { keeper: heartbeat, proof: trialProof(before, preparedWorld, lease) });
    heartbeat.assert();
    at("backed-up", { backup: backupPath });

    // Program part of the backup, then the state file: from here the guard refuses to start.
    saveProgram(root, backupPath, pre.plan, { from: pre.installed.stamp, to: pre.pkgStamp, packageRoot: pkg });
    const created = [...pre.plan.added];
    teller.step("Installing the new program files");
    writeState({
      op: "update", phase: "applying", startedAt: new Date().toISOString(), installRoot: root, packageRoot: pkg,
      backup: made.backup.name, backupPath, created, modulesAside: [], dataTouched: persistentPaths(pre.inventory),
      leaseInstanceId: lease ? lease.instanceId : null, worldFile: pre.worldFile,
      storeFences: fences.map(f => ({ path: f.path || f.worldFile, instanceId: f.instanceId })),
    });
    at("program-saved", {});

    // 4. Apply new files.
    const written = new Map();
    const ordered = guardFirst(pre.plan.files, (f) => f.path);
    const guardCount = ordered.filter((f) => guardRank(f.path) < GUARD_FIRST.length).length;
    const guardShipped = fs.existsSync(toAbs(pkg, GUARD_HOOK_REL));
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
      pruneEmptyParents(root, rel);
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

    // 5. Dependencies (spec 4.6 step 5): old node_modules aside first, so the old code never runs
    // on new packages; a failed npm ci is a failure.
    if (pre.plan.dependencyChanged) {
      writeState({ phase: "dependencies" });
      for (const dir of NODE_MODULE_DIRS) {
        const nm = toAbs(root, dir ? `${dir}/node_modules` : "node_modules");
        if (!fs.existsSync(nm)) {
          if (fs.existsSync(path.join(path.dirname(nm), "package.json"))) {
            writeState({ modulesAside: [...st.modulesAside, { dir, created: true }] });
          }
          continue;
        }
        const aside = path.join(backupPath, MODULES_DIR, dir || "root");
        fs.mkdirSync(path.dirname(aside), { recursive: true });
        writeState({ modulesAside: [...st.modulesAside, { dir, aside }] });
        renameRetry(nm, aside);
      }
      for (const dir of NODE_MODULE_DIRS) {
        const cwd = dir ? toAbs(root, dir) : root;
        if (!fs.existsSync(path.join(cwd, "package.json"))) continue;
        log(`npm ci in ${dir || "the install folder"} ...`);
        const res = await deps.runNpmCi({ cwd });
        heartbeat.assert();
        if (!res || !res.ok) throw new Error(`npm ci failed in ${dir || "the install folder"} (exit ${res ? res.code : "?"}): ${res ? String(res.output || "").trim().split("\n").slice(-3).join(" ") : ""}`);
      }
      at("dependencies", {});
    }

    // 5b. The release's ready-built market program, journalled like the fast class (undo and recover
    // restore the old one). If it cannot go in, the update stays and the player builds it locally.
    if (classified.prebuilt.market) {
      at("market-binary", {});
      const hook = fastUpdate.installPrebuiltMarket({ installRoot: root, packageRoot: pkg, backupPath, deps, log, plan: pre.plan,
        entry: classified.prebuilt.market, writeState, updateProgram, track, onCreated: track, onStatePatch: writeState });
      if (!hook || hook.ok !== true) {
        const note = fastUpdate.marketNotInstalled(hook, root, options.platform);
        pre.notices = [...pre.notices.filter((n) => !n.startsWith("The ready-built market program")), note];
        warnings.push(note);
        log(note);
      }
    }

    // 6. World steps (P4) and market steps (spec 5), after the backup, on the live files.
    writeState({ phase: "migrating" });
    teller.step("Raising the world data");
    const touch = [...new Set([...st.dataTouched, pre.inventory.worldDatabase || "_local/gameStore/gamestore.sqlite"])];
    if (pre.pendingMarket.length) touch.push(pre.inventory.marketDatabase);
    if (touch.length) writeState({ dataTouched: touch });
    if (preparedWorld) {
      heartbeat.assert();
      at("publishing-converted-world", {});
      lease = await publishPreparedGame(pre.worldFile, preparedWorld, lease, fences, times);
      writeState({ leaseInstanceId: lease.instanceId, storeFences: fences.map(f => ({ path: f.path || f.worldFile, instanceId: f.instanceId })) });
      // The converter proved the legacy rows. Audit subsequent world steps
      // under this replacement owner's exact maintenance token.
      before.world = worldUpgrade.capture(pre.worldFile, { lease, exactRows: before.exact, populationProjection: !before.exact, keeper: heartbeat, teller });
      at("published-converted-world", {});
    }
    if (!fs.existsSync(pre.worldFile)) {
      track(pre.inventory.worldDatabase || "_local/gameStore/gamestore.sqlite");
      fs.mkdirSync(path.dirname(pre.worldFile), { recursive: true });
      new (require("node:sqlite").DatabaseSync)(pre.worldFile).close();
      lease = acquireFence(pre.worldFile, times); fences.push(lease);
      writeState({ leaseInstanceId: lease.instanceId, storeFences: fences.map(f => ({ path: f.path || f.worldFile, instanceId: f.instanceId })) });
    }
    heartbeat.assert();
    // Game renews through its own write transaction during synchronous proofs.
    // Market and additional stores still need their separate maintenance leases.
    const renewPeerStores = () => heartbeat.renewExcept(lease);
    const ran = worldUpgrade.migrate({ dbPath: pre.worldFile, codeRoot: pkg, target: pre.contract, steps: pre.steps,
      targetLevel: pre.target, lease, log, onProgress: renewPeerStores, keeper: heartbeat, proveLater: before.exact && Boolean(before.world) });
    log(`World steps run: ${ran.ran.length} (level ${ran.fromLevel} -> ${ran.toLevel}).`);
    at("migrated-world", {});
    if (pre.pendingMarket.length) applyMarketSteps(pre.marketFile, pre.pendingMarket, log, marketLease, heartbeat);
    at("migrated-market", {});
    at("migrated", {});

    // 7. Stamp, receipts, new-world level, then verify.
    writeState({ phase: "verifying" });
    teller.step("Comparing every saved row with the world as it was before");
    const evejsNow = (readJson(toAbs(root, fullTree.VERSION_REL)) || {}).evejsVersion || pre.pkgStamp.evejsVersion;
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
    for (const [file, held] of [[pre.worldFile, lease], [pre.marketFile, marketLease]]) {
      if (!file || !fs.existsSync(file)) continue;
      const check = await heartbeat.whileReading(held, file, () => storeJob.runStoreJob("quickCheck", [file], { keeper: heartbeat }));
      if (!check.ok) problems.push(`${path.basename(file)} failed its check`);
    }
    if (pre.worldFile && fs.existsSync(pre.worldFile)) {
      const level = deps.worldLevel.checkWorldLevel({ dbPath: pre.worldFile, codeLevel: pre.target });
      if (!level.ok) problems.push(level.message);
    }
    if (problems.length) throw new Error(`The check after the update failed: ${problems.join("; ")}.`);
    heartbeat.renewExcept();
    // The world's own comparison is the last one, inside the challenge transaction below (F5').
    proveOthers({ ...stores, before });
    verifyKeptFiles(root, backupPath, pre, written, false, heartbeat);
    const readinessBackup = { name: made.backup.name, manifestHash: sha256File(path.join(backupPath, "manifest.json")) };
    for (const rel of [worldReadiness.PENDING_REL, worldReadiness.READY_REL]) {
      track(rel);
      writeState({ dataTouched: [...new Set([...st.dataTouched, rel])] });
    }
    const pending = worldReadiness.createPending(root, { worldPath: pre.worldFile, backup: readinessBackup, stamp: newStamp });
    if (!pending.ok) throw new Error(pending.message || "The first-start readiness challenge could not be saved.");
    const proven = worldUpgrade.recordUpgradeChallenge({ dbPath: pre.worldFile, lease, pending: pending.pending, onProgress: renewPeerStores,
      keeper: heartbeat, teller, ...finalProof(before, pre.pendingSteps) });
    if (!ran.evidence.length) ran.evidence = pre.pendingSteps.map((step) => ({ id: step.id, contentHash: step.contentHash, proof: proven.proof }));
    at("verified", {});

    // Keep the verified rollback and its old node_modules until this world boots.
    if (!updateProgram(backupPath, { committed: true, committedAt: new Date().toISOString(), created: st.created,
      modules: st.modulesAside, stampWritten: newStamp, readinessNonce: pending.pending.nonce,
      readinessBackup, worldPath: pre.worldFile, migration: ran,
      ...(preparedWorld?.receipt ? { sharedSchemaConversion: preparedWorld.receipt } : {}) })) {
      throw new Error("Could not record applied startup metadata in the pre-update backup.");
    }
    writeState({ phase: "committed" });
    committed = true;
    at("committed", {});
    deps.state.clearState(root);
    st = null;
    heartbeat.stop();
    teller.stop();
    if (lease) {
      lease.release();
      lease = null;
    }
    if (marketLease) { marketLease.release(); marketLease = null; }
    for (const store of otherStores) store.lease.release();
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
    // #514: after the commit, so a slow or failed pack never rolls the update back: the generator
    // writes only the new pack, atomically, and keeps one that exists.
    const moonLines = [];
    if (pre.moonPack) {
      log("Making the moon composition pack with EveJS's generator (about 100 MB, a few minutes) ...");
      const pack = moonPack.generatePack(root, { run: deps.runMoonGenerator });
      if (pack.generated) {
        moonLines.push(`Moon composition pack made: ${moonPack.PACK_REL}. Moon probes, refineries and the Metenox see moon ores from the next start.`);
      } else {
        warnings.push(`The moon composition pack could not be made (${moonPack.reasonText(pack.reason)}${pack.output ? `: ${pack.output}` : ""}). ` +
          `The update files were applied. Make the pack with '${moonPack.COMMAND}'.`);
      }
    }
    const done = [
      `LU ${newStamp.luRelease} (bundle ${newStamp.bundle}) files applied. Waiting for verified Game startup.`,
      ...moonLines,
      `The pre-update backup ${made.backup.name} stays pinned until '${CLI} confirm-update' verifies a successful start.`,
      `To go back: '${CLI} undo-update'.`,
      ...pre.notices,
      ...pre.blockers,
    ];
    done.forEach(log);
    const timings = finishTimings();
    log(`Steps: ${timingLine(timings.steps)} (wall ${Math.round(timings.wallMs / 100) / 10} s).`);
    return { ok: true, applied: true, ready: false, phase: "applied_pending_startup", plan: summary, planSha256, lines: done, blockers: pre.blockers, notices: pre.notices, notes, backup: made.backup, stamp: newStamp, pruned, warnings, refusals: [], ...timings };
  } catch (error) {
    if (heartbeat) heartbeat.stop();
    if (teller) teller.stop();
    if (error instanceof SimulatedCrash) {
      crashed = true;
      return { ok: false, crashed: true, step: error.message, warnings, refusals: [refusal("CRASHED", `Simulated stop at ${error.message}.`, `${recoverHint(root, st)}.`)], ...finishTimings() };
    }
    if (committed) {
      warnings.push(`LU was installed and its rollback remains pinned, but post-update housekeeping stopped: ${error.message}`);
      return { ok: true, phase: "awaiting-first-start", ready: false, backupPath, warnings, refusals: [],
        lines: ["The update is installed. Run recover if an unfinished state is reported, then start LU and confirm only after verified readiness."], ...finishTimings() };
    }
    if (st?.phase === "preparing") {
      deps.state.clearState(root); st = null;
    }
    if (!st) {
      // Nothing was changed yet (the backup, when one was made, is a complete extra backup).
      if (backupPath) {
        try {
          deps.backup.setPinned(backupPath, false, { installRoot: root });
        } catch { /* best effort */ }
      }
      if (error instanceof Refused) return { ok: false, refusals: [error.refusal], warnings, ...finishTimings() };
      if (error.code && error.code.startsWith("LU_")) return refused(refusal(error.code, error.message, "Keep the existing world. Use a release with a named preserving migration for this saved state.", error.details), { warnings, ...finishTimings() });
      return { ok: false, warnings, refusals: [refusal("UPDATE_FAILED", `The update stopped before changing anything: ${error.message}`, "Fix the cause named above and run the update again.", { step: current })], ...finishTimings() };
    }
    log(`FAILED at ${current}: ${error.message}`);
    logOnly(`Details: ${error.stack || error.message}`);
    log("Putting everything back ...");
    try {
      writeState({ phase: "rolling-back", failedAt: current, error: error.message });
      // fw5 piece D: time the rollback phases like the forward steps; the failed result's steps[]
      // then carries the whole run. options.onRollbackStep keeps its meaning (tests inject there).
      putBack(root, st, (step) => {
        const now = Date.now();
        stepsTimed.push({ step, ms: now - lastMarkMs });
        lastMarkMs = now;
        writeProgress({ step });
        if (typeof options.onRollbackStep === "function") options.onRollbackStep(step);
      });
      undoPrebuiltMarketOf(deps, root, st.prebuiltMarket, warnings, log);
      deps.state.clearState(root);
      st = null;
      updateProgram(backupPath, { rolledBack: true });
      try {
        deps.backup.setPinned(backupPath, false, { installRoot: root });
      } catch { /* best effort */ }
      log("Everything was put back.");
      return {
        ok: false, warnings,
        refusals: [refusal("UPDATE_FAILED", `The update failed at "${current}": ${error.message} Everything was put back.`,
          `Keep playing on this version; send update.log from ${backupPath} with your report.`, { step: current, backup: backupPath })],
        ...finishTimings(),
      };
    } catch (rollbackError) {
      log(`ROLLBACK FAILED: ${rollbackError.message}`);
      logOnly(`Details: ${rollbackError.stack || rollbackError.message}`);
      return {
        ok: false, warnings,
        refusals: [{
          code: "UPDATE_ROLLBACK_FAILED", nothingChanged: false,
          message: `The update failed at "${current}" (${error.message}), and putting things back failed too (${rollbackError.message}).`,
          next: `Do not start the server. ${recoverHint(root, st)}. The pre-update backup ${backupPath} is untouched; '${CLI} undo-update' or 'node tools/lu-update.js restore' can also use it.`,
          details: { step: current, backup: backupPath, error: error.message, rollbackError: rollbackError.message },
        }],
        ...finishTimings(),
      };
    }
  } finally {
    if (heartbeat) heartbeat.stop();
    if (teller) teller.stop();
    if (preparedWorld) {
      try { preparedWorld.cleanup(); }
      catch (error) { warnings.push(`Could not remove the private conversion scratch area: ${error.message}`); }
    }
    if (lease && !crashed && !st) {
      try { lease.release(); } catch { /* ends by itself */ }
    }
    if (marketLease && !crashed && !st) { try { marketLease.release(); } catch { /* ends by itself */ } }
    if (!crashed && !st) for (const fence of fences) { try { fence.release(); } catch { /* ends by itself */ } }
    if (backupPath && logLines.length) {
      try {
        fs.appendFileSync(path.join(backupPath, "update.log"), `${logLines.join("\n")}\n`);
      } catch { /* the log is best effort */ }
    }
    // fw5 piece D: the progress file is gone after every exit (ok, refused, failed, crashed). A
    // power cut can leave one behind; its updatedTs says when, and the next run overwrites it.
    if (view) {
      try { await view.dispose(); }
      catch (error) { warnings.push(`Could not remove the dry run's private copies: ${error.message}`); }
    } else {
      try { deps.progress.remove(root); } catch { /* best effort */ }
    }
    lock.release();
  }
}

// ---------------------------------------------------------------------------------------------
// hot-apply (framework P4): program files only, for a small code-only fix. The world and market are NEVER opened for
// writing (rows n/e: 0 writable sqlite opens; reads: stopped check, outbox probe, level, contract). Safety case:
// (1) hotGate allow-list + contract/level/pins equality, (2) a verified BYTE copy of every data file taken while
// stopped, so undo-update rewinds files AND a world the new code wrote at its first start, (3) writer admission closed
// by the same state file the full update writes (the start guard refuses until it is cleared), (4) the world/market
// bytes are compared (size + mtime) before and after the apply.

function canonicalJson(value) {
  if (Array.isArray(value)) return value.map(canonicalJson);
  if (value && typeof value === "object") return Object.fromEntries(Object.keys(value).sort().map((k) => [k, canonicalJson(value[k])]));
  return value;
}

function storeStats(files) {
  return files.filter(Boolean).map((file) => {
    try {
      const st = fs.statSync(file);
      return { file, size: st.size, mtimeMs: st.mtimeMs };
    } catch {
      return { file, size: null, mtimeMs: null };
    }
  });
}

// The world owner row, READ-ONLY (same kind of read as the stopped check and startupReadiness): epoch + whether it is
// still active. null = no world file / no owner row yet. Used as a witness that the new code started and stopped.
function readWorldOwner(worldFile) {
  if (!worldFile || !fs.existsSync(worldFile)) return null;
  const { DatabaseSync } = require("node:sqlite");
  const db = new DatabaseSync(worldFile, { readOnly: true });
  try {
    if (!db.prepare("SELECT 1 FROM sqlite_master WHERE name = '_persistence_owners'").get()) return null;
    const row = db.prepare("SELECT epoch, instance_id, active, lease_expires_at FROM _persistence_owners WHERE owner_role = 'world'").get();
    return row ? { epoch: Number(row.epoch), instanceId: String(row.instance_id), active: Boolean(row.active) } : null;
  } finally {
    db.close();
  }
}

async function hotApply(installRoot, packageRoot, options = {}) {
  const root = path.resolve(installRoot);
  const pkg = packageRoot ? path.resolve(packageRoot) : null;
  const warnings = [];
  const notes = [];
  const logLines = [];
  const log = (line) => {
    logLines.push(`${new Date().toISOString()} ${line}`);
    if (typeof options.log === "function") options.log(line);
  };
  const onStep = typeof options.onStep === "function" ? options.onStep : () => {};
  const crashAt = typeof options.simulateCrashAt === "function" ? options.simulateCrashAt : () => false;
  let current = "pre-check";
  const at = (step, info) => {
    current = step;
    if (crashAt(step, info)) throw new SimulatedCrash(step);
    onStep(step, info);
  };
  const { deps, missing } = resolveDeps(options.deps);
  if (missing.length) {
    return refused(refusal("MODULES_MISSING", `This copy of the update tool is incomplete (missing ${missing.join(", ")}).`,
      "Run the tool from a complete LU release."));
  }
  const lock = deps.backup.acquireRunLock(root, { command: "hot-apply" });
  if (!lock.ok) return { ...lock, warnings };
  let st = null;
  let backupPath = null;
  let crashed = false;
  let committed = false;
  const writeState = (patch) => { st = deps.state.writeState(root, { ...(st || {}), ...patch }); };
  const track = (rel) => {
    if (fs.existsSync(toAbs(root, rel)) || (st.created || []).some((r) => key(r) === key(rel))) return;
    writeState({ created: [...(st.created || []), rel] });
  };
  try {
    const unfinished = deps.state.readState(root);
    if (unfinished) {
      throw new Refused(refusal("RUN_UNFINISHED", `An earlier ${unfinished.op || "restore or update"} on this install did not finish.`,
        `${recoverHint(root, unfinished)} to finish it, then try again.`, { state: unfinished }));
    }
    const waiting = updateBackups(deps, root, (p) => !p.undone && (!p.confirmed || p.confirmationCleanupPending))[0];
    if (waiting) {
      throw new Refused(refusal("PREVIOUS_UPDATE_PENDING", `${waiting.program.hot ? "Hot-apply" : "Update"} ${waiting.name} is still waiting for confirmation.`,
        `Run '${CLI} confirm-update' after startup, or '${CLI} undo-update' to revert it before updating again.`));
    }
    if (hasPendingStartup(root)) {
      throw new Refused(refusal("STARTUP_REQUEST_MISMATCH", "A Game startup request exists without a matching pending backup.",
        "Keep the existing save and backups in place. Resolve the pending update before trying again."));
    }
    // precheck's own stopped check (lease rows read-only + ports) runs in both evaluations, before and after the confirmation.
    const evaluate = async () => {
      const found = await precheck(root, pkg, deps, options, notes, { audit: "outbox" });
      // Settings files are always planned as "carry"; only a carry whose result differs from the installed text is a change.
      const carryChanged = [];
      for (const item of found.plan.files) {
        if (!item.action.startsWith("carry-")) continue;
        const merged = fullTree.contentFor(found.plan, item);
        let now = null;
        try { now = fs.readFileSync(toAbs(root, item.path), "utf8"); } catch { /* new file */ }
        const same = (x, y) => {
          if (x === y) return true;
          try { return JSON.stringify(canonicalJson(JSON.parse(x))) === JSON.stringify(canonicalJson(JSON.parse(y))); } catch { return false; }
        };
        if (merged.text === undefined || now === null || !same(merged.text, now)) carryChanged.push(item.path);
      }
      const migratorFiles = [];
      const readText = (file) => { try { return fs.readFileSync(file, "utf8"); } catch { return null; } };
      for (const item of found.plan.files) {
        if (item.action === "keep-player" || item.action.startsWith("carry-") || /^docs\/|\.md$/i.test(item.path)) continue;
        const content = fullTree.contentFor(found.plan, item);
        const fresh = content.text !== undefined ? content.text : content.source ? readText(content.source) : null;
        if (hotGate.touchesMigrator(readText(toAbs(root, item.path)), fresh)) migratorFiles.push(item.path);
      }
      for (const rel of found.plan.removed || []) {
        if (!/^docs\/|\.md$/i.test(rel) && hotGate.touchesMigrator(readText(toAbs(root, rel)), null)) migratorFiles.push(rel);
      }
      const verdict = hotGate.checkEligible(found, { installedContract: worldContract.readCodeContract(root), carryChanged, migratorFiles });
      if (!verdict.ok) {
        throw new Refused(refusal("HOT_NOT_ELIGIBLE", `This update cannot be hot-applied: ${verdict.reasons.join("; ")}.`,
          `Use the full update: ${CLI} update <release folder> --install <install>.`, { reasons: verdict.reasons }));
      }
      return found;
    };
    let pre = await evaluate();
    const summary = summarize(pre);
    const lines = [`Hot-apply of LU ${pre.pkgStamp.luRelease} (bundle ${pre.pkgStamp.bundle}): program files only.`,
      ...planLines(summary, pre.blockers, pre.notices).slice(1, 3),
      "  The world and market are not opened for writing. A byte copy of them is kept first, so undo-update rewinds everything.",
      "  The first start after a hot-apply is not witnessed by a readiness check: you confirm it yourself with confirm-update."];
    // A new release stamp alone can change the market record name the folder's helper wants.
    const launcherWarning = prebuiltMarketModule.launcherNameWarning({ installRoot: root, packageRoot: pkg, platform: options.platform });
    if (launcherWarning) {
      lines.push(`  Note: ${launcherWarning}`);
      warnings.push(launcherWarning);
    }
    at("checked", {});
    if (options.dryRun) {
      return { ok: true, dryRun: true, hot: true, plan: summary, lines, blockers: [], notices: pre.notices, notes, warnings, refusals: [] };
    }
    if (!options.yes) {
      const yes = typeof options.confirm === "function" ? await options.confirm(lines, summary) : false;
      if (!yes) throw new Refused(refusal("CANCELLED", "The hot-apply was cancelled.", "Run it again and answer y to go ahead."));
    }
    lines.forEach(log);

    // Close writer admission before anything is read for the backup: the start guard refuses while this file exists.
    writeState({ op: "update", phase: "preparing", hot: true, startedAt: new Date().toISOString(), installRoot: root, packageRoot: pkg,
      backupPath: null, worldFile: pre.worldFile, storeFences: [], dataTouched: [], created: [], modulesAside: [], writerBaselineAdoption: null });
    at("preparing", {});
    const rechecked = await evaluate();
    if (JSON.stringify(rechecked.pkgStamp) !== JSON.stringify(pre.pkgStamp) ||
        JSON.stringify(stepPins(rechecked.steps)) !== JSON.stringify(stepPins(pre.steps)) ||
        JSON.stringify(stepPins(rechecked.marketSteps)) !== JSON.stringify(stepPins(pre.marketSteps))) {
      throw new Refused(refusal("PACKAGE_CHANGED", "The target release changed after confirmation.", "Review the intact release and run again."));
    }
    pre = rechecked;

    const storeFiles = [pre.worldFile, pre.marketFile, ...(pre.inventory.entries || []).filter((e) => e.type === "file" && e.sqlite === "main").map((e) => toAbs(root, e.path))];
    const statsBefore = storeStats([...new Set(storeFiles)]);

    // Byte copy of every data file + the program files that change.
    const made = await (deps.hotBackup || hotBackup).createHotBackup(root, {
      label: options.label || `before hot-apply of LU ${pre.pkgStamp.luRelease}`, now: options.now, shape: pre.shape,
      deps: { buildInventory: deps.inventory.buildInventory, checkDiskSpace: deps.inventory.checkDiskSpace, readWorldLevel: deps.worldLevel.readWorldLevel },
    });
    if (!made.ok) throw new Refused(made.refusals[0]);
    backupPath = made.backup.path;
    writeState({ backupPath, backup: made.backup.name });
    const verified = await deps.backup.verifyBackup(backupPath);
    if (!verified.ok) throw new Error(`The hot backup does not verify: ${(verified.problems || []).map((p) => `${p.path}: ${p.problem}`).join("; ")}`);
    log(`Hot backup ${made.backup.name} verified (${made.backup.manifest.totals.files} files byte-copied).`);
    at("backed-up", { backup: backupPath });

    // R-B: the world owner epoch now (stopped, read-only). confirm-update needs a LATER epoch, released: proof of a start.
    const worldOwner = readWorldOwner(pre.worldFile);
    saveProgram(root, backupPath, pre.plan, { from: pre.installed.stamp, to: pre.pkgStamp, packageRoot: pkg, hot: true, worldOwner });
    writeState({ op: "update", phase: "applying", created: [...pre.plan.added], modulesAside: [], dataTouched: [] });
    at("program-saved", {});

    const written = new Map();
    const ordered = guardFirst(pre.plan.files.filter((f) => f.action !== "keep-player" && !f.action.startsWith("carry-")), (f) => f.path);
    ordered.forEach((item, index) => {
      at("apply-file", { path: item.path, index, total: ordered.length });
      const content = fullTree.contentFor(pre.plan, item);
      const target = toAbs(root, item.path);
      if (content.text !== undefined) {
        placeFile(target, { text: content.text, mode: fs.existsSync(target) ? fs.statSync(target).mode & 0o777 : undefined });
        written.set(item.path, sha256Text(content.text));
      } else {
        placeFile(target, { source: content.source });
        written.set(item.path, sha256File(content.source));
      }
    });
    for (const rel of pre.plan.removed) {
      fs.rmSync(toAbs(root, rel), { force: true });
      pruneEmptyParents(root, rel);
    }
    const installedRel = pre.plan.policy.installedFilesManifest;
    track(installedRel);
    writeJson(toAbs(root, installedRel), {
      schema: "evejs.installed-files.v1",
      comment: "Written by the LU update tool and UpdateEveJS.bat. It records what the last update installed, so the " +
        "next one removes exactly what a new release drops and leaves your own files alone.",
      version: pre.pkgStamp.evejsVersion, installedAt: new Date().toISOString(), files: pre.plan.releaseFiles,
    });
    at("applied", {});

    writeState({ phase: "verifying" });
    const newStamp = { ...pre.pkgStamp, evejsVersion: pre.installed.liveEvejsVersion };
    track(fullTree.STAMP_REL);
    deps.stamp.writeStamp(root, newStamp);
    if (pre.shape.shape === "direct-deploy") {
      for (const n of ["install.json.previous", "managed-install.json.previous"]) track(`${fullTree.DIRECT_DEPLOY_DIR}/${n}`);
      const r = fullTree.rewriteDirectDeployReceipts({ installRoot: root, plan: pre.plan, commit: pre.pkgStamp.commit, evejsVersion: newStamp.evejsVersion, backupPath });
      if (!r.rewritten) warnings.push(`Launcher receipts not rewritten: ${r.reason}.`);
    }
    at("verify", {});
    const problems = [];
    for (const [rel, hash] of written) {
      const file = toAbs(root, rel);
      if (!fs.existsSync(file) || sha256File(file) !== hash) problems.push(`${rel} does not match the release`);
    }
    for (const rel of pre.plan.removed) if (fs.existsSync(toAbs(root, rel))) problems.push(`${rel} is still there`);
    const readBack = deps.stamp.readStamp(root);
    if (!readBack.present || !startupReadiness.sameStamp(readBack.stamp, newStamp)) problems.push("the LU version did not read back");
    // The stores were not touched: same size and modification time as before the apply.
    const statsAfter = storeStats(statsBefore.map((s) => s.file));
    if (JSON.stringify(statsAfter) !== JSON.stringify(statsBefore)) problems.push("a saved-world or market file changed during the hot-apply");
    if (problems.length) throw new Error(`The check after the hot-apply failed: ${problems.join("; ")}.`);
    verifyKeptFiles(root, backupPath, pre, written);

    // No readiness challenge is written into the world (nothing here may write it). The backup is marked finished but NOT
    // confirmed: it stays pinned and blocks the next update until the operator runs confirm-update after a good first start
    // (the operator's word: this tool cannot witness the start without a world write); undo-update works until then.
    if (!updateProgram(backupPath, { committed: true, committedAt: new Date().toISOString(), created: st.created, modules: [],
      stampWritten: newStamp, hot: true, worldPath: pre.worldFile, migration: null })) {
      throw new Error("Could not record the hot-apply in the backup.");
    }
    writeState({ phase: "committed" });
    committed = true;
    at("committed", {});
    deps.state.clearState(root);
    st = null;
    try {
      // The hot backup stays PINNED until confirm-update (owner goal 5: keep backup, undo AND confirm).
      const pruned = pruneAll(deps, root, { backupRoot: pre.backupRoot, protect: [made.backup.name] });
      removalLinesOf(deps, pruned).forEach(log);
    } catch (error) {
      warnings.push(`Housekeeping after the hot-apply failed: ${error.message}`);
    }
    const done = [`LU ${newStamp.luRelease} (bundle ${newStamp.bundle}) program files applied; the world and market were not touched.`,
      `Hot-apply pending confirm: the byte copy ${made.backup.name} stays pinned. Start LU; when the start is good run '${CLI} confirm-update'.`,
      `To go back (files, world and market): '${CLI} undo-update'.`, ...pre.notices,
      ...(launcherWarning ? [launcherWarning] : [])];
    done.forEach(log);
    return { ok: true, applied: true, hot: true, ready: true, phase: "hot-applied", plan: summary, lines: done, blockers: [], notices: pre.notices,
      notes, backup: made.backup, stamp: newStamp, warnings, refusals: [] };
  } catch (error) {
    if (error instanceof SimulatedCrash) {
      crashed = true;
      return { ok: false, crashed: true, step: error.message, warnings, refusals: [refusal("CRASHED", `Simulated stop at ${error.message}.`, `${recoverHint(root, st)}.`)] };
    }
    if (committed) {
      warnings.push(`The hot-apply is installed; housekeeping stopped: ${error.message}`);
      return { ok: true, applied: true, hot: true, backupPath, warnings, refusals: [], lines: [] };
    }
    if (st?.phase === "preparing") { deps.state.clearState(root); st = null; }
    if (!st) {
      if (error instanceof Refused) return { ok: false, refusals: [error.refusal], warnings };
      if (error.code && String(error.code).startsWith("LU_")) {
        return refused(refusal(error.code, error.message, "Keep the existing world; fix the cause named above, then run it again.", error.details), { warnings });
      }
      return { ok: false, warnings, refusals: [refusal("UPDATE_FAILED", `The hot-apply stopped before changing anything: ${error.message}`,
        "Fix the cause named above and run it again.", { step: current })] };
    }
    log(`FAILED at ${current}: ${error.message}`);
    log("Putting everything back ...");
    try {
      writeState({ phase: "rolling-back", failedAt: current, error: error.message });
      if (backupPath && readProgram(backupPath)) putBack(root, st, typeof options.onRollbackStep === "function" ? options.onRollbackStep : () => {});
      deps.state.clearState(root);
      st = null;
      if (backupPath) updateProgram(backupPath, { rolledBack: true });
      log("Everything was put back.");
      return { ok: false, warnings, refusals: [refusal("UPDATE_FAILED", `The hot-apply failed at "${current}": ${error.message} Everything was put back.`,
        "Keep playing on this version; send update.log with your report.", { step: current, backup: backupPath })] };
    } catch (rollbackError) {
      log(`ROLLBACK FAILED: ${rollbackError.message}`);
      return { ok: false, warnings, refusals: [{ code: "UPDATE_ROLLBACK_FAILED", nothingChanged: false,
        message: `The hot-apply failed at "${current}" (${error.message}), and putting things back failed too (${rollbackError.message}).`,
        next: `Do not start the server. ${recoverHint(root, st)}.`, details: { step: current, backup: backupPath } }] };
    }
  } finally {
    if (backupPath && logLines.length) {
      try { fs.appendFileSync(path.join(backupPath, "update.log"), `${logLines.join("\n")}\n`); } catch { /* best effort */ }
    }
    void crashed;
    lock.release();
  }
}

// ---------------------------------------------------------------------------------------------
// undo-update, confirm-update

function updateBackups(deps, root, wanted) {
  return deps.backup.listBackups(root)
    .filter((b) => b.complete && b.kind === "pre-update" && b.location !== "second")
    .map((b) => ({ ...b, program: readProgram(b.path) }))
    .filter((b) => b.program && b.program.committed && !b.program.rolledBack && wanted(b.program))
    .sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)));
}

// The second copy of a byte safety backup, on the pattern of backup.js's own copyToSecondFolder:
// every entry copied, the manifest last, the copy verified, and only this run's folder removed
// when it fails. A failure is a warning, never a failed undo (the full path works the same way).
async function secondCopyOf(sourceDir, secondRoot, manifest) {
  // backup.js's own copy: it also carries the recorded -wal sidecars of a byte snapshot.
  const result = await require("./backup.js").copyToSecondFolder(sourceDir, secondRoot, manifest);
  if (!result.ok) throw new Error(result.reason);
  return { path: result.path };
}

// Piece C (fw5 design sec 3 row C): undo-update's safety backup as a byte snapshot. The full
// path rewrites every SQLite store with VACUUM INTO (minutes on a large world); a byte copy of
// the stopped, cleanly closed files is the same rollback point at copy speed. The stopped+clean
// precondition is the caller's (hotBackup.pendingSidecars found nothing): no -wal/-journal holds
// unsaved pages, so the plain copy is a consistent snapshot. A source whose size or mtime moves
// during the copy is never certified. Entries follow the fast class's manifest shape (byte-copy
// mains with their sidecar list, sourceStat), so the result restores through the same
// restore.js path; the kind stays "pre-restore", an ordinary backup under the 2+2 keep rule.
async function byteSafetyBackup(deps, root, inventory, options = {}) {
  const B = require("./backup.js");
  const date = options.now instanceof Date ? options.now : new Date();
  const backupRoot = path.resolve(options.backupRoot || deps.backup.defaultBackupRoot(root));
  const disk = deps.inventory.checkDiskSpace({ installRoot: root, backupRoot, neededBytes: inventory.totals.neededBytes });
  if (!disk.ok) return { ok: false, refusals: disk.refusals, warnings: [] };
  const target = B.uniqueBackupDir(backupRoot, date, "pre-restore");
  const dir = target.dir;
  const warnings = [];
  fs.mkdirSync(path.join(dir, "data"), { recursive: true });
  try {
    const entries = [];
    const excluded = (inventory.excluded || []).map((e) => ({ ...e }));
    for (const entry of inventory.entries) {
      if (!B.isSafeRelative(entry.path)) {
        throw Object.assign(new Error(`the inventory named a path outside the install: ${entry.path}`), { code: "UNSAFE_PATH" });
      }
      if (entry.type === "link") {
        entries.push({ path: entry.path, type: "link", linkTarget: entry.linkTarget, size: entry.size, category: entry.category });
        continue;
      }
      if (entry.copyMethod === "skip-sidecar") {
        excluded.push({ path: entry.path, type: "file", linkTarget: null, reason: "sqlite-sidecar", sqliteMain: entry.sqliteMain });
        continue;
      }
      const source = toAbs(root, entry.path);
      // bigint stats: a plain stat has no mtimeNs/ctimeNs, which made this check size-only.
      const before = fs.statSync(source, { bigint: true });
      const copy = toAbs(path.join(dir, "data"), entry.path);
      fs.mkdirSync(path.dirname(copy), { recursive: true });
      await fs.promises.copyFile(source, copy);
      const after = fs.statSync(source, { bigint: true });
      if (after.ino !== before.ino || after.size !== before.size ||
          after.mtimeNs !== before.mtimeNs || after.ctimeNs !== before.ctimeNs) {
        throw new Error(`${entry.path} changed while it was copied`);
      }
      const mode = Number(before.mode) & 0o777;
      try { fs.chmodSync(copy, mode); fs.utimesSync(copy, Number(before.atimeNs) / 1e9, Number(before.mtimeNs) / 1e9); } catch { /* best effort */ }
      entries.push({
        path: entry.path, type: "file", linkTarget: null, category: entry.category,
        copyMethod: entry.copyMethod === "vacuum-into" ? "byte-copy" : entry.copyMethod,
        mode, size: Number(before.size), sha256: await B.sha256File(copy),
        // The shape of hotBackup.sourceStat (piece A): strings for the bigint fields, size a Number.
        sourceStat: { ino: String(before.ino), size: Number(before.size), mtimeNs: String(before.mtimeNs), ctimeNs: String(before.ctimeNs) },
        ...(entry.sqlite === "main" ? { sidecars: [] } : {}),
      });
    }
    // A store that woke up during the copy (a -wal or -journal now holds pages) makes the plain
    // copy an inconsistent snapshot: the stopped+clean precondition has to hold afterwards too.
    const late = hotBackup.pendingSidecars(root, inventory.entries);
    if (late.length) throw new Error(`a store did not stay closed while it was copied (${late.join(", ")} now hold data)`);
    const facts = B.installFacts(root);
    const files = entries.filter((e) => e.type === "file");
    const worldEntry = inventory.worldDatabase ? entries.find((e) => e.type === "file" && e.path === inventory.worldDatabase) : null;
    let level = { level: null, source: "no-world" };
    if (worldEntry && typeof deps.worldLevel.readWorldLevel === "function") {
      level = { level: deps.worldLevel.readWorldLevel(toAbs(root, worldEntry.path)).level, source: "world" };
    }
    const manifest = {
      format: B.MANIFEST_FORMAT, tool: { name: B.TOOL_NAME, version: B.TOOL_VERSION },
      name: target.name, createdAt: date.toISOString(), kind: "pre-restore",
      label: options.label == null ? null : String(options.label), pinned: false, withLogs: false, hot: true,
      os: { platform: process.platform, arch: process.arch, node: process.version },
      installRoot: root, installShape: null,
      luStamp: facts.luStamp, evejsVersion: facts.evejsVersion, configSchemaVersion: facts.configSchemaVersion,
      worldDataLevel: level.level, worldDataLevelSource: level.source, stampWorldDataLevel: facts.stampWorldDataLevel,
      worldDatabase: inventory.worldDatabase || null, marketDatabase: inventory.marketDatabase || null,
      referenceData: {
        fingerprint: inventory.reference ? inventory.reference.fingerprint : null,
        tables: inventory.reference ? inventory.reference.tables : 0,
        entries: inventory.reference ? inventory.reference.entries : [],
      },
      entries, excluded,
      totals: { files: files.length, links: entries.length - files.length, bytes: files.reduce((sum, e) => sum + e.size, 0) },
      warnings: [],
    };
    // Written last, atomically: a folder without it is never trusted.
    B.writeJsonAtomic(path.join(dir, B.MANIFEST_FILE), manifest);
    const secondFolder = options.secondFolder === undefined
      ? B.readSettings(root).secondBackupFolder : options.secondFolder;
    if (secondFolder) {
      try {
        await secondCopyOf(dir, path.resolve(secondFolder), manifest);
      } catch (error) {
        warnings.push(`The second copy in ${secondFolder} failed: ${error.message}`);
      }
    }
    return { ok: true, backup: { name: target.name, path: dir, manifest }, warnings, refusals: [] };
  } catch (error) {
    fs.rmSync(dir, { recursive: true, force: true });
    return refused(refusal("BACKUP_FAILED", `The safety byte snapshot failed: ${error.message}`,
      "Check free space and file permissions, then run the command again.",
      { error: error.message }), { warnings });
  }
}

/**
 * Go back to the state before the last update: data (P3 restoreBackup), program files and
 * node_modules. Everything played since the update is lost; a safety backup of it is taken first.
 * options: { yes, confirm(lines), backup (name), deps, env, now, log }
 */
async function undoUpdate(installRoot, options = {}) {
  const root = path.resolve(installRoot);
  const warnings = [];
  const log = typeof options.log === "function" ? options.log : () => {};
  const { deps, missing } = resolveDeps(options.deps);
  if (missing.length) return refused(refusal("MODULES_MISSING", `This copy of the update tool is incomplete (missing ${missing.join(", ")}).`, "Run the tool from the installed LU release."));
  const lock = deps.backup.acquireRunLock(root, { command: "undo-update" });
  if (!lock.ok) return { ...lock, warnings };
  let lease = null;
  try {
    const unfinished = deps.state.readState(root);
    if (unfinished) {
      return refused(refusal("RUN_UNFINISHED", `An earlier ${unfinished.op || "run"} did not finish.`, `${recoverHint(root, unfinished)} first.`, { state: unfinished }));
    }
    const candidates = updateBackups(deps, root, p => !p.undone && (!options.dataOnly ||
      p.dataMigration === true && [p.files, p.modules, p.created].every(list => Array.isArray(list) && list.length === 0)));
    const chosen = options.backup ? candidates.find((b) => b.name === options.backup) : candidates[0];
    if (!chosen) return refused(refusal("NOTHING_TO_UNDO", options.dataOnly
      ? "There is no committed data migration with that backup." : "There is no finished update to undo.",
      "Use 'node tools/lu-update.js list' to see available backups."));
    // C5 (fw5 sec 2.4 rollback window): a NAMED undo rewinds to that exact snapshot, so it is
    // accepted only while it is still the newest rollback point. After a later update ran (a
    // newer committed pre-update backup exists, confirmed or not), the window for this name is
    // closed: undo the newest update instead.
    if (options.backup) {
      // Undone points are no rollback point any more: with a later update undone (auto-rollback
      // or undo-update), the one before it is the newest in effect again.
      const tookEffect = updateBackups(deps, root, p => !p.undone);
      const newest = tookEffect[0];
      if (newest && newest.name !== chosen.name) {
        return refused(refusal("UNDO_WINDOW_CLOSED",
          `A later update ran after ${chosen.name}, so going back to it now would skip that update's rollback point.`,
          `Run '${CLI} undo-update' without a --backup name to undo the newest update.`,
          { chosen: chosen.name, newest: newest.name }));
      }
    }

    const servers = await deps.inventory.checkServersStopped(root, { env: options.env });
    if (!servers.ok) return refused(servers.refusals[0]);
    const inventory = deps.inventory.buildInventory(root, {});
    const elsewhere = require("./backup").dataRootOverrideRefusal(inventory, root);
    if (elsewhere) return refused(elsewhere);
    const to = chosen.program.from || {};
    const change = options.dataOnly ? `Restore the saved data from before migration (${chosen.name}).`
      : `Undo the update to LU ${(chosen.program.to || {}).luRelease}: back to LU ${to.luRelease || "bundle 0 (no LU stamp)"} with the data of ${chosen.name}.`;
    const lines = [
      change,
      "Everything played since the update is lost (a safety backup of it is taken first).",
    ];
    if (!options.yes) {
      const yes = typeof options.confirm === "function" ? await options.confirm(lines) : false;
      if (!yes) return refused(refusal("CANCELLED", "Undo was cancelled.", "Run it again and answer y to go ahead."));
    }
    for (const f of chosen.program.files) {
      const src = toAbs(path.join(chosen.path, PROGRAM_DIR), f.path);
      if (!fs.existsSync(src) || sha256File(src) !== f.sha256) {
        return refused(refusal("BACKUP_DAMAGED", `The saved program file ${f.path} in ${chosen.name} is missing or damaged.`, "Restore an older backup with 'node tools/lu-update.js restore'."));
      }
    }
    const v = await deps.backup.verifyBackup(chosen.path);
    if (!v.ok) return refused(refusal("BACKUP_DAMAGED", `The data in ${chosen.name} does not verify.`, "Restore an older backup with 'node tools/lu-update.js restore'.", { problems: v.problems }));

    const keep = OPERATOR_KEEP_ON_UNDO.map((rel) => ({ rel, text: fs.existsSync(toAbs(root, rel)) ? fs.readFileSync(toAbs(root, rel)) : null }));
    // Each snapshot/restore fences every SQLite store. The restore's durable
    // continuation then keeps the start guard active through the program undo.
    // Row C: with every store stopped and cleanly closed (no -wal/-journal holds unsaved pages),
    // the safety backup is a byte snapshot - seconds on a large world instead of the full
    // VACUUM INTO rewrite. Anything less clean keeps today's full backup.
    const onUndoStep = typeof options.onStep === "function" ? options.onStep : () => {};
    const pending = hotBackup.pendingSidecars(root, inventory.entries);
    let safety;
    if (pending.length === 0) {
      safety = await byteSafetyBackup(deps, root, inventory, {
        now: options.now, label: `before undo-update of ${chosen.name}` });
      onUndoStep("safety-byte", { path: safety.ok ? safety.backup.path : null });
    } else {
      safety = await deps.backup.createBackup(root, {
        kind: "pre-restore", label: `before undo-update of ${chosen.name}`, runLock: lock, prune: false,
        now: options.now, deps: inventoryDeps(deps),
      });
      onUndoStep("safety-full", { path: safety.ok ? safety.backup.path : null });
    }
    if (!safety.ok) return refused(safety.refusals[0]);
    warnings.push(...(safety.warnings || []));
    // C2: the safety backup of the played data is verified before the restore writes anything;
    // a damaged one stops the undo with nothing changed.
    const safetyVerified = await deps.backup.verifyBackup(safety.backup.path);
    onUndoStep("safety-verified", { path: safety.backup.path, problems: safetyVerified.ok ? 0 : (safetyVerified.problems || []).length });
    if (!safetyVerified.ok) {
      return refused(refusal("SAFETY_BACKUP_FAILED",
        `The safety backup of the played data (${safety.backup.name}) does not verify: ${(safetyVerified.problems || []).length} file(s) do not match.`,
        "Nothing was changed. Check free space and file permissions, then run undo-update again.",
        { problems: safetyVerified.problems }));
    }
    log(`Safety backup of the played data: ${safety.backup.name}${pending.length === 0 ? " (byte snapshot)" : ""}.`);

    const continuation = {
      op: "undo-update", phase: "program", startedAt: new Date().toISOString(), installRoot: root,
      backup: chosen.name, backupPath: chosen.path, created: chosen.program.created || [],
      modulesAside: chosen.program.modules || [], dataTouched: [],
      prebuiltMarket: chosen.program.prebuiltMarket || null,
      operatorKeep: keep.map(entry => ({ path: entry.rel, exists: entry.text !== null,
        ...(entry.text !== null ? { base64: entry.text.toString("base64"),
          sha256: crypto.createHash("sha256").update(entry.text).digest("hex") } : {}) })),
    };
    // P3 persists this before its first swap, then atomically hands its journal
    // to the program undo. Even a crash between these two phases is recoverable.
    const restored = await deps.restore.restoreBackup(root, chosen.path, {
      allowProgramMismatch: !options.dataOnly, safetyBackup: false, runLock: lock, protect: [chosen.name],
      deps: { ...deps.inventory, checkWorldLevel: deps.worldLevel.checkWorldLevel },
      afterRestore: continuation,
      simulateCrashAt: (step, info) => Boolean(options.simulateCrashAt?.(`restore-${step}`, info)),
    });
    if (!restored.ok) return { ...restored, warnings: [...warnings, ...(restored.warnings || [])], safetyBackup: safety.backup };
    for (const k of keep) {
      if (k.text !== null) placeFile(toAbs(root, k.rel), { text: k.text });
      else fs.rmSync(toAbs(root, k.rel), { force: true });
    }
    log("Data restored.");
    removalLinesOf(deps, restored.pruned).forEach(log);

    const undoState = deps.state.readState(root);
    if (!undoState || undoState.op !== "undo-update" || undoState.backupPath !== chosen.path) {
      throw new Error("The restore did not persist its undo-update continuation; do not start LU before recovery");
    }
    if (options.simulateCrashAt?.("restored-data", {})) {
      return { ok: false, crashed: true, step: "restored-data", warnings,
        refusals: [refusal("CRASHED", "Simulated stop after data restore, before program undo.", `${recoverHint(root, undoState)}.`)] };
    }
    try {
      putBack(root, undoState, (step, info) => {
        if (typeof options.simulateCrashAt === "function" && options.simulateCrashAt(step, info)) throw new SimulatedCrash(step);
      });
    } catch (error) {
      if (!(error instanceof SimulatedCrash)) throw error;
      return { ok: false, crashed: true, step: error.message, warnings, refusals: [refusal("CRASHED", `Simulated stop at ${error.message}.`, `${recoverHint(root, undoState)}.`)] };
    }
    // fw5 R3: the old market binary and receipt went back with the other program files; remove
    // the pre-built market build the update created (idempotent, so recover can finish it).
    undoPrebuiltMarketOf(deps, root, undoState.prebuiltMarket, warnings, log);
    updateProgram(chosen.path, { undone: true, undoneAt: new Date().toISOString() });
    deps.state.clearState(root);
    afterUndo(deps, root, chosen.path, warnings).forEach(log);
    const message = options.dataOnly
      ? `Restored pre-migration data from ${chosen.name}. Later progress is kept in safety backup ${safety.backup.name}.`
      : `Back to LU ${to.luRelease || "bundle 0 (no LU stamp)"} as it was before the update. Everything played since the update is lost; it is kept in backup ${safety.backup.name}.`;
    log(message);
    // Real-machine test #6: an undo to a version from before this tool leaves the install without
    // it, while its backups stay. Name the command that still reaches them.
    const toolLine = noToolLine(root, chosen.program.packageRoot);
    if (toolLine) log(toolLine);
    try {
      const market = marketProgram.marketProgramStatus(root);
      if (market.state === "out-of-date") market.lines.forEach(log);
    } catch { /* best effort */ }
    return { ok: true, message, restored: chosen.name, safetyBackup: safety.backup, warnings, refusals: [] };
  } finally {
    if (lease) {
      try { lease.release(); } catch { /* ends by itself */ }
    }
    lock.release();
  }
}

// ---------------------------------------------------------------------------------------------
// Leftover pins (real-machine test 14 Nov, finding F1): an update killed after its backup was
// pinned but before it recorded itself (no state file yet) leaves a pinned pre-update backup that
// no update waits for. The keep rule never counts a pinned backup, so it would stay for good. The
// same holds when a best-effort unpin after a rollback or undo failed. Such a backup is a complete,
// verified backup of the data before that update: it is unpinned (never deleted here) and named.

function sizeText(bytes) {
  return bytes == null ? "? MB" : `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function hasPendingStartup(root) {
  return Boolean(startupReadiness.localFileStat(root, worldReadiness.PENDING_REL) ||
    startupReadiness.localFileStat(root, worldReadiness.READY_REL) ||
    startupReadiness.localFileStat(root, startupReadiness.REQUEST_REL));
}

/** Pinned pre-update backups that no update waits for and no unfinished run names. */
function leftoverPins(deps, root) {
  const st = deps.state.readState(root);
  if (st && st.unreadable) return []; // cannot tell which backup the cut-off run uses
  const named = st && typeof st.backupPath === "string" ? path.resolve(st.backupPath) : null;
  const sizeOf = typeof deps.backup.folderBytes === "function" ? deps.backup.folderBytes : () => null;
  const pinned = deps.backup.listBackups(root)
    .filter((b) => b.complete && b.kind === "pre-update" && b.pinned && b.location !== "second")
    .map((b) => ({ ...b, program: readProgram(b.path) }));
  // A missing or damaged program receipt is not authority to release a startup backup.
  const request = startupReadiness.readStartupRequest(root);
  if (request && !pinned.some((b) => b.program?.committed && b.program.startupRequest?.nonce === request.nonce)) return [];
  if (startupReadiness.localFileStat(root, worldReadiness.PENDING_REL) || startupReadiness.localFileStat(root, worldReadiness.READY_REL)) {
    const pending = readJson(toAbs(root, worldReadiness.PENDING_REL));
    if (!pending || !pinned.some((b) => b.program?.committed && b.program.readinessNonce === pending.nonce)) return [];
  }
  return pinned
    .filter((b) => path.resolve(b.path) !== named)
    .filter((b) => !(b.program && b.program.committed && !b.program.rolledBack && !b.program.undone && (!b.program.confirmed || b.program.confirmationCleanupPending)))
    .map((b) => ({ name: b.name, path: b.path, sizeBytes: sizeOf(b.path) }));
}

function leftoverLine(b) {
  return `Pinned with no update waiting: ${b.name} (${sizeText(b.sizeBytes)}), left by an update or undo that did not finish. ` +
    `'${CLI} recover' unpins it so the keep rule counts it; nothing is deleted.`;
}

/**
 * Unpin every leftover pin (call it holding the run lock, with no run unfinished). Each one is
 * named on screen (returned lines) and in the backup folder's update.log.
 * Returns { released: [{ name, sizeBytes }], lines, warnings }.
 */
function releaseLeftoverPins(deps, root) {
  const released = [];
  const lines = [];
  const warnings = [];
  let found = [];
  try {
    found = leftoverPins(deps, root);
  } catch (error) {
    warnings.push(`Could not check for backups left pinned: ${error.message}`);
  }
  for (const b of found) {
    try {
      const done = deps.backup.setPinned(b.path, false, { installRoot: root });
      if (done && done.ok === false) throw new Error((done.refusals && done.refusals[0] && done.refusals[0].message) || "its manifest cannot be read");
      updateProgram(b.path, { leftoverUnpinnedAt: new Date().toISOString() });
      released.push({ name: b.name, sizeBytes: b.sizeBytes });
      lines.push(`Unpinned ${b.name} (${sizeText(b.sizeBytes)}): an update or undo that did not finish had left it pinned. ` +
        "It is an ordinary backup now and counts under the keep rule.");
    } catch (error) {
      warnings.push(`Could not unpin ${b.name}, which an update or undo that did not finish left pinned: ${error.message}`);
    }
  }
  const logged = [...lines, ...warnings];
  if (logged.length) {
    try {
      const file = path.join(backupRootOf(deps, root), "update.log");
      fs.mkdirSync(path.dirname(file), { recursive: true });
      const at = new Date().toISOString();
      fs.appendFileSync(file, logged.map((l) => `${at} ${l}\n`).join(""));
    } catch { /* the screen still names each one */ }
  }
  return { released, lines, warnings };
}

/** A line when the install has no complete copy of this tool (null when it has one). */
function noToolLine(root, packageRoot) {
  const complete = (dir) => fs.existsSync(path.join(dir, "tools", "lu-update.js")) &&
    fs.existsSync(path.join(dir, "tools", "lu-update", "backup.js")) && fs.existsSync(path.join(dir, "tools", "lu-update", "restore.js"));
  if (complete(root)) return null;
  const pkg = typeof packageRoot === "string" ? path.resolve(packageRoot) : null;
  const tool = pkg && pkg !== root && complete(pkg) ? path.join(pkg, "tools", "lu-update.js") : "<LU release folder>/tools/lu-update.js";
  return `This version has no LU update tool, but its backups are still in ${path.join(root, "_backup", "lu-data")}. ` +
    `To list or restore them, run the tool of an LU release with --install: 'node "${tool}" list --install "${root}"'.`;
}

/**
 * The end of an undo (real-machine test note N1): the backup it went back to was pinned, and
 * protected during the data restore. Now unpinned, it is one more unpinned pre-update backup, so
 * the keep rule runs again without protection: 2 newest unpinned pre-update backups stay, not 3.
 * Returns the removal lines (screen and update.log, through pruneInstall).
 */
function afterUndo(deps, root, backupPath, warnings) {
  try {
    deps.backup.setPinned(backupPath, false, { installRoot: root });
  } catch (error) {
    warnings.push(`Could not unpin ${path.basename(backupPath)}: ${error.message}. The next recover, confirm-update or update unpins it.`);
  }
  try {
    return removalLinesOf(deps, pruneAll(deps, root, { backupRoot: backupRootOf(deps, root) }));
  } catch (error) {
    warnings.push(`Pruning old backups failed: ${error.message}`);
    return [];
  }
}

function finishConfirmation(deps, root, chosen) {
  if (chosen.program.readinessNonce) {
    const cleared = worldReadiness.clearConfirmed(root, { nonce: chosen.program.readinessNonce });
    if (!cleared.ok) throw new Error(cleared.message);
  } else {
    const request = startupReadiness.readStartupRequest(root);
    if (request) {
      if (request.nonce !== chosen.program.startupRequest?.nonce) throw new Error("Another update owns the startup request.");
      for (const rel of [startupReadiness.READY_REL, startupReadiness.REQUEST_REL]) {
        if (startupReadiness.localFileStat(root, rel)) fs.rmSync(toAbs(root, rel));
      }
    }
  }
  fs.rmSync(path.join(chosen.path, MODULES_DIR), { recursive: true, force: true });
  const pin = deps.backup.setPinned(chosen.path, false, { installRoot: root });
  if (pin?.ok === false) throw new Error(pin.refusals?.[0]?.message || "The verified backup could not be unpinned.");
  if (!updateProgram(chosen.path, { confirmationCleanupPending: false, modules: [] })) {
    throw new Error("The backup program receipt is missing.");
  }
}

function pickContract(c) {
  return { populationRevision: c?.populationRevision ?? null, territoryVersion: c?.territoryVersion ?? null,
    storageSchemaVersion: c?.storageSchemaVersion ?? null, rowSplitRevision: c?.rowSplitRevision ?? 0 };
}

function getStartupReadiness(deps, root, chosen, recordConfirmation) {
  const pending = (code, message) => ({ ready: false, phase: "applied_pending_startup", code, message });
  let connection;
  try {
    const program = chosen.program;
    if (program.hot) {
      // A hot-apply writes no readiness evidence (no world write). Confirmation = the operator's command, accepted only if the
      // installed stamp still reads back as the one the hot-apply wrote.
      const readBack = deps.stamp.readStamp(root);
      if (!readBack.present || !startupReadiness.sameStamp(readBack.stamp, program.stampWritten)) {
        return pending("STARTUP_REQUEST_MISMATCH", "The installed LU version is not the one this hot-apply wrote.");
      }
      if (!recordConfirmation) return pending("HOT_PENDING_CONFIRM", "Hot-apply pending confirm: start LU, and when the start is good run confirm-update.");
      const seen = readWorldOwner(program.worldPath);
      const recordedEpoch = program.worldOwner ? program.worldOwner.epoch : 0;
      if (!seen || !(seen.epoch > recordedEpoch)) {
        return pending("HOT_NOT_STARTED", "LU has not started on the hot-applied files yet (the world owner epoch did not go up). Start LU, check it, stop it, then confirm.");
      }
      if (seen.active) return pending("HOT_NOT_STARTED", "LU did not stop cleanly: start and stop it again, or undo-update.");
      const receipt = { hot: true, stamp: program.stampWritten, owner: { epoch: seen.epoch, instanceId: seen.instanceId } };
      if (recordConfirmation && recordConfirmation(receipt) !== true) {
        return pending("STARTUP_REQUEST_MISMATCH", "Could not record confirmation in the hot-apply backup.");
      }
      return { ready: true, phase: "runtime_ready", receipt };
    }
    if (!program.readinessNonce) {
      return startupReadiness.checkStartupReadiness(root, program, deps.stamp.readStamp(root), recordConfirmation);
    }
    for (const rel of [worldReadiness.PENDING_REL, worldReadiness.READY_REL]) {
      if (!startupReadiness.localFileStat(root, rel)) {
        return pending("STARTUP_NOT_READY", "The upgraded server has not published verified NPC readiness.");
      }
    }
    if (program.readinessBackup?.name !== chosen.name ||
        program.readinessBackup.manifestHash !== sha256File(path.join(chosen.path, "manifest.json"))) {
      return pending("STARTUP_REQUEST_MISMATCH", "The startup challenge does not name this verified rollback backup.");
    }
    const { WORLD_REL } = require("./inventory.js");
    const worldFile = toAbs(root, WORLD_REL);
    const identity = startupReadiness.readWorldIdentity(root);
    if (!identity || typeof program.worldPath !== "string" || path.relative(worldFile, program.worldPath)) {
      return pending("STARTUP_WORLD_MISMATCH", "The upgrade challenge does not name this installation's Game database.");
    }
    const checkArgs = {
      nonce: program.readinessNonce, backup: program.readinessBackup, stamp: program.stampWritten, worldPath: worldFile,
    };
    const { DatabaseSync } = require("node:sqlite");
    // Heavy part FIRST, outside the write lock, in ONE read snapshot (no torn read when the Game saves mid-read) that also
    // yields the fingerprint. Holding BEGIN IMMEDIATE across it starved the running Game's saves (16 Dec 'NOT SAVING').
    // Under the lock only the fingerprint is re-compared (milliseconds).
    const checked = worldReadiness.checkReady(root, recordConfirmation ? { ...checkArgs, snapshot: true } : checkArgs);
    if (!checked.ok) return pending("STARTUP_RECEIPT_INVALID", checked.message);
    if (recordConfirmation && !checked.fingerprint) {
      // No fingerprint = nothing cheap to prove under the lock. Never fall back to the full read under the lock.
      return pending("STARTUP_CONFIRM_BUSY", "Could not take the readiness fingerprint. Retry confirm-update.");
    }
    const before = checked.fingerprint;
    if (!startupReadiness.sameWorldIdentity(identity, startupReadiness.readWorldIdentity(root))) {
      return pending("STARTUP_WORLD_MISMATCH", "The Game database changed while confirming readiness.");
    }
    if (recordConfirmation) {
      // The fingerprint may stand in for the full read only if it reproduces the contract that read just returned and
      // the receipts were in place; otherwise fall back to the full check under the lock (never a weaker check).
      const covered = before.pending && before.ready && before.witness !== null &&
        JSON.stringify(before.fields) === JSON.stringify(pickContract(checked.receipt.actualContract));
      // Exclude a new Game writer until acceptance is durable. mode=rw never creates a save. A short busy wait (below the
      // server's 10 s budget) with a retry replaces the old instant refusal when the Game is mid-commit.
      connection = new DatabaseSync(`${pathToFileURL(worldFile).href}?mode=rw`, { timeout: 750 });
      let begun = false;
      for (let attempt = 0; !begun; attempt += 1) {
        try { connection.exec("BEGIN IMMEDIATE"); begun = true; } catch (error) {
          if (attempt >= 2 || ![5, 6].includes(error.errcode & 0xff)) throw error;
        }
      }
      const lockedAt = Date.now();
      let proof;
      if (covered) {
        const now = worldReadiness.confirmFingerprint(root, connection);
        if (JSON.stringify(now) !== JSON.stringify(before)) {
          return pending("STARTUP_RECEIPT_INVALID", "The saved world or its readiness receipts changed while confirming readiness. Retry confirm-update.");
        }
        if (!startupReadiness.sameWorldIdentity(identity, startupReadiness.readWorldIdentity(root))) {
          return pending("STARTUP_WORLD_MISMATCH", "The Game database changed while confirming readiness.");
        }
        proof = checked;
      } else {
        proof = worldReadiness.checkReady(root, checkArgs);
        if (!proof.ok) return pending("STARTUP_RECEIPT_INVALID", proof.message);
        if (!startupReadiness.sameWorldIdentity(identity, startupReadiness.readWorldIdentity(root))) {
          return pending("STARTUP_WORLD_MISMATCH", "The Game database changed while confirming readiness.");
        }
      }
      if (recordConfirmation(proof.receipt) !== true) {
        return pending("STARTUP_REQUEST_MISMATCH", "Could not record confirmation in the pre-update backup.");
      }
      return { ready: true, phase: "runtime_ready", receipt: proof.receipt, lockHoldMs: Date.now() - lockedAt, lockMode: covered ? "fingerprint" : "full" };
    }
    return { ready: true, phase: "runtime_ready", receipt: checked.receipt };
  } catch (error) {
    if (recordConfirmation && [5, 6].includes(error.errcode & 0xff)) {
      return pending("STARTUP_CONFIRM_BUSY", "Game or another SQLite writer is busy. Retry confirmation after it releases the Game save.");
    }
    return pending("STARTUP_EVIDENCE_UNREADABLE", `Could not verify Game startup readiness: ${error.message}`);
  } finally { connection?.close(); }
}

/** Migrate the saves of an already-installed source/release tree. No launcher or
 * program-file replacement is needed; backup/recover/undo use the same journal. */
async function migrateSavedWorld(installRoot, options = {}) {
  const root = path.resolve(installRoot);
  const codeRoot = options.codeRoot || root;
  const { deps, missing } = resolveDeps(options.deps);
  if (missing.length) return refused(refusal("MODULES_MISSING", "The LU migration tool is incomplete.", "Use an intact LU release."));
  // moveWorld.js runs this as its last step, under its own run lock and over its own finished ("placed") journal.
  const lock = options.runLock || deps.backup.acquireRunLock(root, { command: "migrate" });
  if (!lock.ok) return lock;
  const carried = options.moveWorld ? { moveWorld: { from: options.moveWorld.from } } : {};
  const fences = [];
  let heartbeat = null, st = null, backupPath = null, crashed = false;
  let preparedWorld = null;
  const log = options.log || (() => {});
  const times = options.lockTimes;
  const teller = createTeller({ log, steps: options.dryRun ? 0 : 6, everyMs: options.tellEveryMs });
  const at = (step) => {
    if (options.simulateCrashAt?.(step)) throw new SimulatedCrash(step);
    if (options.onStep) options.onStep(step);
  };
  try {
    const open = deps.state.readState(root);
    if (open && !(options.moveWorld && open.op === "move-world" && open.phase === "placed")) throw new Refused(refusal("RUN_UNFINISHED", "An LU operation did not finish.", "Run LU recover first."));
    if (updateBackups(deps, root, p => !p.undone && !p.confirmed).length) throw new Refused(refusal("PREVIOUS_UPDATE_UNCONFIRMED", "An earlier update still needs a healthy first start.", "Confirm or undo it before migrating again."));
    if (updateBackups(deps, root, p => !p.undone && p.confirmationCleanupPending).length) throw new Refused(refusal("CONFIRM_CLEANUP_PENDING", "The previous confirmation cleanup did not finish.", "Run confirm-update again before migrating."));
    let inventory = deps.inventory.buildInventory(root, { env: options.env });
    const shape = deps.inventory.detectInstallShape(root);
    if (!shape.backupAllowed) throw new Refused(shape.refusal || refusal("UNKNOWN_SHAPE", "This is not a supported LU save layout.", "Use the supported LU install layout."));
    refuseWorldElsewhere(root, inventory, `Run '${CLI} migrate' again.`);
    if (inventory.preservationIssues?.length) throw new Refused(refusal("PRESERVATION_INVENTORY_INCOMPLETE", "The complete persistent save is not available in this install layout.", "Keep the world and resolve external, linked or unreadable data first.", inventory.preservationIssues));
    const stopped = await deps.inventory.checkServersStopped(root, { env: options.env });
    if (!stopped.ok) throw new Refused(stopped.refusals[0]);
    let worldFile = toAbs(root, inventory.worldDatabase || "_local/gameStore/gamestore.sqlite");
    let marketFile = inventory.marketDatabase ? toAbs(root, inventory.marketDatabase) : null;
    const worldBaseline = deps.checkWorldWriterBaseline(root);
    if (!worldBaseline.ok) throw new Refused(refusal(worldBaseline.code, worldBaseline.message, worldBaseline.next));
    if (marketFile) {
      const baseline = deps.checkWriterBaseline(root, { platform: options.platform });
      if (!baseline.ok) throw new Refused(refusal(baseline.code, baseline.message, baseline.next));
    }
    const steps = deps.worldLevel.loadSteps(toAbs(codeRoot, fullTree.MIGRATIONS_REL));
    const target = deps.worldLevel.codeWorldDataLevel(steps);
    const formatRefusal = require("./worldLevel.js").checkWorldFormat({ dbPath: worldFile, tree: codeRoot });
    if (formatRefusal) throw new Refused(refusal(formatRefusal.code, formatRefusal.message, "Keep the saved world on a release with a compatible schema."));
    const contract = worldContract.readCodeContract(codeRoot);
    let planned = worldUpgrade.plan({ dbPath: worldFile, codeRoot, target: contract, steps, targetLevel: target });
    // A real run reads every store in full before it writes (below, under the locks); a dry run has only this read.
    if (options.dryRun) teller.step("Reading the saved world as it is now");
    for (const entry of inventory.entries) if (entry.type === "file" && entry.sqlite === "main") {
      if (options.dryRun) worldUpgrade.capture(toAbs(root, entry.path), { exactRows: true, teller });
      else worldUpgrade.probeOutbox(toAbs(root, entry.path));
    }
    const disk = deps.inventory.checkDiskSpace({ installRoot: root, backupRoot: backupRootOf(deps, root), neededBytes: inventory.totals.neededBytes * 2 });
    if (!disk.ok) throw new Refused(disk.refusals[0]);
    const marketSteps = loadMarketSteps(toAbs(codeRoot, fullTree.MARKET_STEPS_REL));
    let pendingMarket = pendingMarketSteps(marketFile, marketSteps);
    const lines = [`Preserve and migrate this world's saved data to LU world-data level ${target}.`,
      ...planned.pending.map(step => `  ${step.id}`), "A verified full backup stays pinned until this LU starts successfully."];
    const rehearsal = () => ({ inventory, worldFile, marketFile, backupRoot: backupRootOf(deps, root),
      plan: { packageRoot: codeRoot, installRoot: root }, contract, steps, target, pendingMarket, marketSteps,
      ...savePreparationTarget(codeRoot, worldFile, fs.existsSync(worldFile)) });
    at("checked");
    if (options.dryRun) {
      const pre = rehearsal();
      teller.step("Trying the change on a copy");
      preparedWorld = await prepareGameStore(pre, deps);
      await rehearse(pre, null, deps, preparedWorld, { teller });
      return { ok: true, dryRun: true, plan: planned, lines, warnings: [], refusals: [] };
    }
    if (!options.moveWorld) lines.push(raiseTime(root, inventory, steps.filter(step => planned.pending.some(p => p.id === step.id)),
      [neededConversion(codeRoot, worldFile) && "converting the saved world"])); // a move has said it for the whole
    if (options.yes && !options.moveWorld) log(lines.at(-1));
    if (!options.yes && !(typeof options.confirm === "function" && await options.confirm(lines, planned))) throw new Refused(refusal("CANCELLED", "Migration cancelled.", "Run migrate again when ready."));
    st = deps.state.writeState(root, { ...carried, op: "update", phase: "preparing", startedAt: new Date().toISOString(), installRoot: root,
      packageRoot: codeRoot, worldFile, backupPath: null, storeFences: [], dataTouched: [], created: [], modulesAside: [] });
    at("preparing");
    inventory = deps.inventory.buildInventory(root, { env: options.env });
    if (Object.keys(inventory.dataRootOverride || {}).length || inventory.preservationIssues?.length) throw new Refused(refusal("PRESERVATION_INVENTORY_INCOMPLETE", "Persistent data changed to an unsupported layout after confirmation.", "Review the complete saved-world layout and retry."));
    worldFile = toAbs(root, inventory.worldDatabase || "_local/gameStore/gamestore.sqlite");
    marketFile = inventory.marketDatabase ? toAbs(root, inventory.marketDatabase) : null;
    const active = await deps.inventory.checkServersStopped(root, { env: options.env });
    if (!active.ok) throw new Refused(active.refusals[0]);
    planned = worldUpgrade.plan({ dbPath: worldFile, codeRoot, target: contract, steps, targetLevel: target });
    pendingMarket = pendingMarketSteps(marketFile, marketSteps);
    if (marketFile) {
      const baseline = deps.checkWriterBaseline(root, { platform: options.platform });
      if (!baseline.ok) throw new Refused(refusal(baseline.code, baseline.message, baseline.next));
    }
    let lease = null, marketLease = null;
    if (fs.existsSync(worldFile)) { lease = acquireFence(worldFile, times); fences.push(lease); }
    if (marketFile) { marketLease = acquireFence(marketFile, times); fences.push(marketLease); }
    const otherStores = fenceOtherStores(root, inventory, [worldFile, marketFile], fences, times);
    heartbeat = keepFences(fences, times);
    st = deps.state.writeState(root, { ...st, leaseInstanceId: lease?.instanceId || null, storeFences: fences.map(f => ({ path: f.path || f.worldFile, instanceId: f.instanceId })) });
    teller.step("Reading the saved world as it is now");
    const raised = steps.filter(step => planned.pending.some(p => p.id === step.id));
    const stores = { marketFile, marketLease, otherStores, pendingMarket, keeper: heartbeat };
    const before = readBefore({ ...stores, worldFile, lease, raised, teller });
    at("read-before");
    teller.step("Making the backup");
    const made = await deps.backup.createBackup(root, { kind: "pre-update", label: "before LU world migration", pinned: true,
      runLock: lock, lease, leases: fences, ignoreState: true, skipChecks: true, prune: false, deps: inventoryDeps(deps), now: options.now,
      keeper: heartbeat, teller });
    if (!made.ok) throw new Refused(made.refusals[0]);
    backupPath = made.backup.path;
    st = deps.state.writeState(root, { ...st, backupPath, backup: made.backup.name });
    teller.step("Checking the backup");
    const verified = await deps.backup.verifyBackup(backupPath, { checkedBefore: true });
    if (!verified.ok) throw new Error("The pre-migration backup did not verify.");
    heartbeat.assert();
    const pre = rehearsal();
    teller.step("Trying the change on a copy");
    preparedWorld = await prepareGameStore(pre, deps, path.join(backupPath, "data"), heartbeat);
    await rehearse(pre, backupPath, deps, preparedWorld, { keeper: heartbeat, proof: trialProof(before, preparedWorld, lease) });
    heartbeat.assert();
    at("backed-up");
    const stamp = deps.stamp.readStamp(root).stamp;
    saveProgram(root, backupPath, { save: [] }, { from: stamp, to: stamp, packageRoot: codeRoot, dataMigration: true });
    const readiness = require("./worldReadiness");
    const touched = [...new Set([...persistentPaths(inventory), inventory.worldDatabase || "_local/gameStore/gamestore.sqlite", readiness.PENDING_REL, readiness.READY_REL])];
    st = deps.state.writeState(root, { ...carried, op: "update", phase: "migrating", startedAt: new Date().toISOString(), installRoot: root,
      backup: made.backup.name, backupPath, dataTouched: touched, created: [], modulesAside: [], worldFile,
      leaseInstanceId: lease?.instanceId || null,
      storeFences: fences.map(f => ({ path: f.path || f.worldFile, instanceId: f.instanceId })) });
    at("program-saved");
    teller.step("Raising the world data");
    if (preparedWorld) {
      at("publishing-converted-world");
      lease = await publishPreparedGame(worldFile, preparedWorld, lease, fences, times);
      st = deps.state.writeState(root, { ...st, leaseInstanceId: lease.instanceId,
        storeFences: fences.map(f => ({ path: f.path || f.worldFile, instanceId: f.instanceId })) });
      before.world = worldUpgrade.capture(worldFile, { lease, exactRows: before.exact, populationProjection: !before.exact, keeper: heartbeat, teller });
      at("published-converted-world");
    }
    if (!fs.existsSync(worldFile)) {
      fs.mkdirSync(path.dirname(worldFile), { recursive: true });
      fs.closeSync(fs.openSync(worldFile, "wx"));
      lease = acquireFence(worldFile, times); fences.push(lease);
      st = deps.state.writeState(root, { ...st, leaseInstanceId: lease.instanceId, storeFences: fences.map(f => ({ path: f.path || f.worldFile, instanceId: f.instanceId })) });
    }
    const renewPeerStores = () => heartbeat.renewExcept(lease);
    const result = worldUpgrade.migrate({ dbPath: worldFile, codeRoot, target: contract, steps,
      targetLevel: target, lease, log, onProgress: renewPeerStores, keeper: heartbeat, proveLater: before.exact && Boolean(before.world) });
    at("migrated-world");
    if (pendingMarket.length) applyMarketSteps(marketFile, pendingMarket, log, marketLease, heartbeat);
    at("migrated-market");
    teller.step("Comparing every saved row with the world as it was before");
    // The world's own comparison is the last one, inside the transaction of the last write (recordUpgradeChallenge).
    proveOthers({ ...stores, before });
    verifyKeptFiles(root, backupPath, { plan: { removed: [] } }, new Map(), false, heartbeat);
    heartbeat.assert();
    const readinessBackup = { name: made.backup.name, manifestHash: sha256File(path.join(backupPath, "manifest.json")) };
    const pending = readiness.createPending(root, { worldPath: worldFile, backup: readinessBackup });
    if (!pending.ok) throw new Error(pending.message);
    const proven = worldUpgrade.recordUpgradeChallenge({ dbPath: worldFile, lease, pending: pending.pending, onProgress: renewPeerStores,
      keeper: heartbeat, teller, ...finalProof(before, raised) });
    if (!result.evidence.length) result.evidence = raised.map(step => ({ id: step.id, contentHash: step.contentHash, proof: proven.proof }));
    at("verified");
    updateProgram(backupPath, { committed: true, committedAt: new Date().toISOString(), readinessNonce: pending.pending.nonce,
      readinessBackup, worldPath: worldFile, migration: result,
      ...(preparedWorld?.receipt ? { sharedSchemaConversion: preparedWorld.receipt } : {}) });
    deps.state.writeState(root, { ...st, phase: "committed" });
    st = { ...st, phase: "committed" };
    at("committed");
    deps.state.clearState(root); st = null;
    return { ok: true, phase: "awaiting-first-start", ready: false, backup: made.backup, migration: result, lines,
      warnings: [], refusals: [] };
  } catch (error) {
    if (heartbeat) heartbeat.stop();
    if (error instanceof SimulatedCrash) {
      crashed = true;
      return { ok: false, crashed: true, step: error.message, warnings: [], refusals: [refusal("CRASHED", `Simulated stop at ${error.message}.`, recoverHint(root, st))] };
    }
    if (st?.phase === "committed") return { ok: true, phase: "awaiting-first-start", ready: false, backupPath,
      warnings: [`Migration committed; housekeeping stopped: ${error.message}. Run recover before starting LU.`], refusals: [] };
    if (st?.phase === "preparing") { deps.state.clearState(root); st = null; }
    if (st) {
      try { putBack(root, st); updateProgram(backupPath, { rolledBack: true }); deps.state.clearState(root); st = null; }
      catch (rollback) { return { ok: false, warnings: [], refusals: [{ code: "UPDATE_ROLLBACK_FAILED", nothingChanged: false,
        message: `Migration failed (${error.message}); rollback failed (${rollback.message}).`, next: "Do not start LU. Run recover; the verified backup is retained." }] }; }
    }
    if (backupPath && !st) deps.backup.setPinned(backupPath, false, { installRoot: root });
    return refused(error instanceof Refused ? error.refusal : refusal(error.code || "UPDATE_FAILED", error.message, "Keep the world. Resolve the reported compatibility issue or restore the matching LU release."));
  } finally {
    teller.stop();
    if (heartbeat) heartbeat.stop();
    if (preparedWorld) {
      try { preparedWorld.cleanup(); }
      catch (error) { log(`Could not remove the private conversion scratch area: ${error.message}`); }
    }
    if (!st && !crashed) for (const fence of fences.reverse()) { try { fence.release(); } catch { /* expiry/recover retains safety */ } }
    if (!options.runLock) lock.release();
  }
}

// A fast update with a backup-folder configured records secondCopy {required, ok:false} and makes the
// copy after the apply. Until that copy verified, the primary is never released or pruned: retry it
// here; if the folder is no longer configured the requirement is waived (the owner removed it).
async function secondCopyGate(root, chosen) {
  const need = chosen.program.secondCopy;
  if (!need || !need.required || need.ok) return null;
  const B = require("./backup.js");
  const folder = B.readSettings(root).secondBackupFolder;
  if (!folder) return null;
  let result;
  try {
    const read = B.readManifest(chosen.path);
    if (!read.ok) throw new Error("the primary manifest cannot be read");
    result = await B.copyToSecondFolder(chosen.path, path.resolve(folder), read.manifest);
  } catch (error) {
    result = { ok: false, reason: error.message };
  }
  if (!result.ok) {
    return refused(refusal("SECOND_COPY_MISSING", `The second copy of ${chosen.name} in ${folder} does not exist or did not verify (${result.reason}).`,
      "The rollback backup stays pinned. Fix the second backup folder (or clear it with 'backup-folder --off'), then run confirm-update again."));
  }
  updateProgram(chosen.path, { secondCopy: { required: true, ok: true, folder: path.resolve(folder), path: result.path, verifiedAt: new Date().toISOString() } });
  return null;
}

/** The first start after an update went fine: unpin the pre-update backup and drop the old node_modules. */
async function confirmUpdate(installRoot, options = {}) {
  const root = path.resolve(installRoot);
  const { deps, missing } = resolveDeps(options.deps);
  if (missing.length) return refused(refusal("MODULES_MISSING", `This copy of the update tool is incomplete (missing ${missing.join(", ")}).`, "Run the tool from the installed LU release."));
  const lock = deps.backup.acquireRunLock(root, { command: "confirm-update" });
  if (!lock.ok) return lock;
  try {
    const unfinished = deps.state.readState(root);
    if (unfinished) return refused(refusal("RUN_UNFINISHED", "A restore or update did not finish.", `${recoverHint(root, unfinished)} first.`));
    const chosen = updateBackups(deps, root, (p) => !p.undone && (!p.confirmed || p.confirmationCleanupPending))[0];
    // Reading the whole backup again takes minutes on a slow PC: said first, so that the silence is not taken for a hang.
    if (chosen && !chosen.program.confirmed) (options.log || (() => {}))("Checking the backup before confirming: this can take a few minutes. Please wait.");
    if (chosen) {
      const gate = await secondCopyGate(root, chosen);
      if (gate) return gate;
    }
    if (chosen && !chosen.program.confirmed) {
      const verified = await deps.backup.verifyBackup(chosen.path);
      if (!verified.ok) return refused(refusal("BACKUP_UNVERIFIED", "The pinned rollback backup no longer verifies.", "Keep it pinned and repair/restore the backup before confirming this update."));
      const saved = verified.manifest || deps.backup.readManifest(chosen.path).manifest;
      if (chosen.program.readinessNonce && saved?.marketDatabase && fs.existsSync(toAbs(root, saved.marketDatabase))) {
        const market = deps.checkWriterBaseline(root, { platform: options.platform });
        if (!market.ok || market.state === "build-before-serve") return refused(refusal("MARKET_BUILD_NOT_VERIFIED",
          "The updated market program has not been built and verified for these sources.", "Run LU build-market (or the supported core starter), start the updated market, then confirm-update again. The rollback remains pinned."));
      }
      // Record approval while the readiness check still excludes a new Game
      // owner. Startup files, saved modules and the pin are cleaned up after it.
      const proof = getStartupReadiness(deps, root, chosen, receipt => updateProgram(chosen.path, {
        confirmed: true, confirmedAt: new Date().toISOString(), startupReady: receipt, confirmationCleanupPending: true,
      }));
      if (!proof.ready) {
        return refused(refusal(proof.code, proof.message,
          `Keep the rollback backup pinned. Check the Game startup, then retry '${CLI} confirm-update' or undo the update.`),
        { ready: false, phase: proof.phase, backup: chosen.name });
      }
    }
    if (chosen) {
      try {
        finishConfirmation(deps, root, chosen);
      } catch (error) {
        return { ok: true, ready: true, phase: "confirmed", backup: chosen.name,
          message: "Startup confirmed. Backup cleanup is pending.",
          warnings: [`Retry confirm-update to finish cleaning up ${chosen.name}: ${error.message}`], refusals: [] };
      }
    }
    if (!chosen) {
      try {
        if (hasPendingStartup(root)) {
          return refused(refusal("STARTUP_REQUEST_MISMATCH", "A Game startup request exists without a matching pending backup.",
            "Keep the existing save and backups in place. Resolve the pending update before trying again."));
        }
      } catch (error) {
        return refused(refusal("STARTUP_EVIDENCE_UNREADABLE", error.message,
          "Keep the existing save and backups in place. Resolve the pending update before trying again."));
      }
    }
    // Old pins with no associated transaction are now safe to release.
    const leftovers = releaseLeftoverPins(deps, root);
    if (!chosen && !leftovers.released.length) {
      return { ...refused(refusal("NOTHING_TO_CONFIRM", "There is no update waiting for confirmation.", "Nothing to do.")), warnings: leftovers.warnings };
    }
    const pruned = pruneAll(deps, root, { backupRoot: backupRootOf(deps, root) });
    const message = chosen ? `Update confirmed. ${chosen.name} is now an ordinary backup and may be pruned later.`
      : "There is no update waiting for confirmation; only the backups named above were unpinned.";
    return { ok: true, ready: chosen ? true : null, phase: chosen ? "confirmed" : null, backup: chosen ? chosen.name : null, released: leftovers.released, pruned,
      lines: [...leftovers.lines, ...removalLinesOf(deps, pruned)], message, warnings: leftovers.warnings, refusals: [] };
  } finally {
    lock.release();
  }
}

/** Build a verifiable native market program without touching saved data. */
async function buildMarket(installRoot, options = {}) {
  const root = path.resolve(installRoot);
  const { deps, missing } = resolveDeps(options.deps);
  if (missing.length) return refused(refusal("MODULES_MISSING", "The LU tools are incomplete.", "Use an intact LU source/release tree."));
  const lock = deps.backup.acquireRunLock(root, { command: "build-market" });
  if (!lock.ok) return lock;
  try {
    const unfinished = deps.state.readState(root);
    if (unfinished) return refused(refusal("RUN_UNFINISHED", "An LU update or restore is unfinished.", recoverHint(root, unfinished)));
    const stopped = await deps.inventory.checkServersStopped(root, { env: options.env });
    if (!stopped.ok) return { ...stopped, warnings: [] };
    const built = await (deps.buildNativeMarket || marketProgram.buildNativeMarket)(root, { platform: options.platform, onOutput: options.onOutput });
    if (!built.ok) return { ok: false, warnings: [], refusals: [{ code: built.code, message: built.message,
      nothingChanged: false, savedWorldUnchanged: true, next: "Resolve the Cargo/source error and run build-market again; saved world data was not changed.", details: { output: built.output || "" } }] };
    return { ...built, warnings: [], refusals: [], lines: [`Built and verified the native market program: ${built.binary}.`] };
  } finally { lock.release(); }
}

// ---------------------------------------------------------------------------------------------
// recover, status (P3 verdict note a: update runs are finished here; restores go to P3)

async function recover(installRoot, options = {}) {
  const root = path.resolve(installRoot);
  const warnings = [];
  const { deps, missing } = resolveDeps(options.deps);
  if (missing.length) return refused(refusal("MODULES_MISSING", `This copy of the update tool is incomplete (missing ${missing.join(", ")}).`, "Run the tool from the installed LU release."));
  // After the cut-off run (if any) is finished: unpin what an update cut off before it recorded
  // itself left pinned (finding F1). Under the run lock, so a running update's own backup is never
  // taken for a leftover.
  const withLeftovers = (result) => {
    if (!result || !result.ok) return result;
    const lock = deps.backup.acquireRunLock(root, { command: "recover" });
    if (!lock.ok) return { ...result, warnings: [...(result.warnings || []), ...lock.refusals.map((r) => `Backups left pinned were not checked: ${r.message}`)] };
    try {
      if (deps.state.readState(root)) return result;
      const leftovers = releaseLeftoverPins(deps, root);
      return { ...result, released: leftovers.released, lines: [...(result.lines || []), ...leftovers.lines],
        warnings: [...(result.warnings || []), ...leftovers.warnings] };
    } finally {
      lock.release();
    }
  };
  const first = deps.state.readState(root);
  if (!first) return withLeftovers({ ok: true, action: "none", warnings, refusals: [] });
  if (first.op === "move-world") {
    const lock = deps.backup.acquireRunLock(root, { command: "recover" });
    if (!lock.ok) return { ...lock, warnings };
    try {
      return { ok: true, op: "move-world", ...require("./moveWorld.js").recoverMove(root, first), warnings, refusals: [] };
    } catch (error) {
      return { ok: false, warnings, refusals: [{ code: "RECOVER_FAILED", nothingChanged: false, message: `Finishing the cut-off world move failed: ${error.message}`,
        next: "Do not start the server. Check free space and file permissions, then run the command again." }] };
    } finally { lock.release(); }
  }
  if (first.unreadable || !["update", "undo-update"].includes(first.op)) {
    const restored = await deps.restore.recoverInterruptedRun(root, { deps: options.restoreDeps });
    if (restored.ok && ["undo-update", "move-world"].includes(deps.state.readState(root)?.op)) return recover(root, options);
    // A world move whose files were put back starts again from the old folder; its copy is of no use.
    if (restored.ok && first.afterRestore?.op === "move-world") {
      fs.rmSync(toAbs(root, require("./moveWorld.js").COPY_REL), { recursive: true, force: true, maxRetries: 3 });
    }
    return withLeftovers(restored);
  }

  const lock = deps.backup.acquireRunLock(root, { command: "recover" });
  if (!lock.ok) return { ...lock, warnings };
  try {
    const st = deps.state.readState(root);
    if (!st) return { ok: true, action: "none", warnings, refusals: [] };
    const servers = await deps.inventory.checkServersStopped(root, { env: options.env });
    // The cut-off run's own lease is no reason to wait.
    const blocking = (servers.refusals || []).filter((r) => {
      if (r.code !== "LEASE_ACTIVE") return true;
      const live = (servers.leases || []).filter((l) => l.live);
      const own = new Set([st.leaseInstanceId, ...(st.storeFences || []).map(f => f.instanceId)].filter(Boolean));
      return !(live.length > 0 && live.every(l => own.has(l.instanceId)));
    });
    if (!servers.ok && blocking.length) return { ok: false, warnings, refusals: blocking };

    let action;
    if (st.op === "update" && st.phase === "preparing") {
      releaseLeftoverLease(deps, st, warnings);
      deps.state.clearState(root);
      if (st.backupPath) {
        try { deps.backup.setPinned(st.backupPath, false, { installRoot: root }); } catch { /* incomplete backups stay visible */ }
      }
      return { ok: true, action: "preparation-cleared", warnings, refusals: [] };
    } else if (st.op === "update" && st.phase === "committed") {
      action = "finished";
    } else if (st.op === "update") {
      putBack(root, st);
      undoPrebuiltMarketOf(deps, root, st.prebuiltMarket, warnings);
      updateProgram(st.backupPath, { rolledBack: true });
      try {
        deps.backup.setPinned(st.backupPath, false, { installRoot: root });
      } catch { /* best effort */ }
      action = "rolled-back";
    } else {
      // undo-update: the data is already back; finish putting the program back.
      putBack(root, st);
      undoPrebuiltMarketOf(deps, root, st.prebuiltMarket, warnings);
      updateProgram(st.backupPath, { undone: true, undoneAt: new Date().toISOString() });
      action = "finished";
    }
    deps.state.clearState(root);
    releaseLeftoverLease(deps, st, warnings);
    // A finished undo ends as undo-update ends: its backup unpinned and the keep rule applied.
    const undoLines = st.op === "undo-update" ? afterUndo(deps, root, st.backupPath, warnings) : [];
    const leftovers = releaseLeftoverPins(deps, root);
    warnings.push(...leftovers.warnings);
    return { ok: true, action, op: st.op, backup: st.backupPath, released: leftovers.released, lines: [...undoLines, ...leftovers.lines], warnings, refusals: [] };
  } catch (error) {
    return {
      ok: false, warnings,
      refusals: [{ code: "RECOVER_FAILED", nothingChanged: false, message: `Finishing the interrupted ${first.op} failed: ${error.message}`,
        next: `Do not start the server. Check file permissions, then ${recoverHint(root, first).replace(/^Run/, "run")} again; the backup ${first.backupPath} is untouched.`, details: { error: error.message } }],
    };
  } finally {
    lock.release();
  }
}

function getUpdateStatus(installRoot, options = {}) {
  const root = path.resolve(installRoot);
  const { deps } = resolveDeps(options.deps);
  const status = deps.restore && typeof deps.restore.getStatus === "function" ? deps.restore.getStatus(root)
    : (() => {
      const s = deps.state.readState(root);
      return { unfinished: Boolean(s), op: s ? s.op : null, phase: s ? s.phase : null, state: s };
    })();
  let awaitingConfirm = null;
  let startup = null;
  try {
    const pending = updateBackups(deps, root, (p) => !p.undone && (!p.confirmed || p.confirmationCleanupPending))[0];
    if (pending) {
      awaitingConfirm = pending.name;
      if (!status.unfinished) {
        const { receipt, ...proof } = pending.program.confirmed
          ? { ready: true, phase: "confirmed", cleanupPending: true }
          : getStartupReadiness(deps, root, pending);
        startup = { ...proof, backup: pending.name };
      }
    }
  } catch { /* listing is best effort */ }
  let space = null;
  try {
    if (typeof deps.backup.spaceReport === "function") space = deps.backup.spaceReport(root, { backupRoot: backupRootOf(deps, root) });
  } catch (error) {
    space = { lines: [`Backup folder size and free space could not be read: ${error.message}.`] };
  }
  let market = null;
  try {
    market = marketProgram.marketProgramStatus(root, { platform: options.platform });
  } catch (error) {
    market = { state: "unknown", lines: [`Market program state could not be read: ${error.message}.`] };
  }
  // Backups an update or undo that did not finish left pinned (finding F1). Status only names
  // them; recover, confirm-update and the next update unpin them. Not while a run holds the lock:
  // a running update's own backup is pinned before the update records itself.
  let leftoverPinned = [];
  try {
    if (!status.unfinished && !runLockHeld(deps, root)) leftoverPinned = leftoverPins(deps, root);
  } catch { /* listing is best effort */ }
  const installStaging = listInstallStaging(root);
  const leftoverLines = leftoverPinned.map(leftoverLine);
  if (installStaging.length) {
    leftoverLines.push("Temporary LU install folders beside this destination. Review them only after any install has stopped.",
      ...installStaging.map((folder) => "  " + folder));
  }
  return { ...status, awaitingConfirm, startup, leftoverPinned, installStaging, leftoverLines, space, market };
}

/** True while another live process on this machine holds the install's run lock. */
// The dry run's run-lock check: same answer as acquireRunLock, nothing written.
function peekRunLock(deps, root) {
  if (typeof deps.backup.checkRunLock === "function") return deps.backup.checkRunLock(root);
  if (!runLockHeld(deps, root)) return { ok: true, release() {} };
  return refused(refusal("RUN_IN_PROGRESS", "Another backup, restore or update is running on this install.", "Wait for it to finish and try again."));
}

function runLockHeld(deps, root) {
  const file = typeof deps.backup.runLockPath === "function" ? deps.backup.runLockPath(root) : path.join(backupRootOf(deps, root), ".run.lock");
  let holder;
  try {
    holder = JSON.parse(fs.readFileSync(file, "utf8"));
  } catch (error) {
    // A lock file that exists but cannot be read (e.g. a bare pid): treat as held.
    return error.code !== "ENOENT";
  }
  if (!holder || holder.host !== os.hostname() || !Number.isInteger(holder.pid)) return true;
  if (holder.pid === process.pid) return false;
  try {
    process.kill(holder.pid, 0);
    return true;
  } catch (error) {
    return error.code === "EPERM";
  }
}

if (!isMainThread && workerData?.luUpdaterRehearsal) {
  try {
    const { worldPins, marketPins, pendingMarketIds, ...input } = workerData.luUpdaterRehearsal;
    const steps = require("./worldLevel.js").loadSteps(toAbs(input.codeRoot, fullTree.MIGRATIONS_REL));
    const marketSteps = loadMarketSteps(toAbs(input.codeRoot, fullTree.MARKET_STEPS_REL));
    if (JSON.stringify(stepPins(steps)) !== JSON.stringify(worldPins) ||
        JSON.stringify(stepPins(marketSteps)) !== JSON.stringify(marketPins)) {
      throw Object.assign(new Error("Migration steps changed between planning and rehearsal."), { code: "LU_MIGRATION_HISTORY_CHANGED" });
    }
    const pendingMarket = marketSteps.filter(step => pendingMarketIds.includes(step.id));
    parentPort.postMessage({ result: rehearseCopies({ ...input, steps, pendingMarket }) });
  } catch (error) {
    parentPort.postMessage({ error: { message: error.message, code: error.code, details: error.details } });
  }
}

module.exports = {
  updateInstall,
  hotApply,
  legacyWriterAdoption,
  migrateSavedWorld,
  buildMarket,
  undoUpdate,
  defaultRunNode,
  confirmUpdate,
  recover,
  getUpdateStatus,
  loadMarketSteps,
  BIRTH_REL,
  PROGRAM_FILE,
  MARKET_STEPS_TABLE,
  npmInvocation,
  renameRetry,
  GUARD_FIRST,
  guardRank,
  // FW5 piece A: the shared internals fastUpdate.js reuses (it requires this module lazily,
  // because this module requires it at its top). Pure re-exports, no behavior change.
  Refused,
  SimulatedCrash,
  refusal,
  refused,
  precheck,
  stepPins,
  guardFirst,
  verifyGuardInPlace,
  saveProgram,
  readProgram,
  updateProgram,
  putBack,
  undoPrebuiltMarketOf,
  verifyKeptFiles,
  pruneAll,
  removalLinesOf,
  releaseLeftoverPins,
  summarize,
  placeFile,
  writeJson,
  sha256File,
  sha256Text,
  pruneEmptyParents,
};
