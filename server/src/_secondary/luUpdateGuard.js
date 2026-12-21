"use strict";

// Server-start hook for the LU update framework (b23 O3 P3, spec section 7).
//
// server/index.js calls enforceAtStart() before the store opens. It refuses to start while a
// restore or update is unfinished, or when the world is newer than this code; the rules live in
// tools/lu-update/guard.js. An install without that file (no update framework) starts exactly as
// before. A guard file that exists but throws or fails to load refuses the start (fail closed,
// exit 1, error text on stderr). No launcher change is needed on Windows or Linux.

const fs = require("node:fs");
const path = require("node:path");

const WORLD_FILE_NAME = "gamestore.sqlite";
// The in-memory first-start recorder installed by tools/lu-update/firstStart.js
// (processRef[Symbol.for(...)]), consulted by publishAfterBind below.
const FIRST_START_RECORDER = Symbol.for("evejs.luFirstStartRecorder");

// Cheap read of the pending receipt the first-start verification owns. Used only to decide
// whether the verification module must load; a receipt that cannot be parsed leaves the
// readiness publish refusing (it validates the receipt again) instead of blocking here.
function pendingFastReceipt(installRoot) {
  try {
    const file = path.join(installRoot, "_local/lu-update/world-upgrade-pending.json");
    if (!fs.existsSync(file)) return null;
    const value = JSON.parse(fs.readFileSync(file, "utf8"));
    return value && typeof value === "object" && value.phase === "pending" &&
      value.lineage && value.lineage.kind === "fingerprint" ? value : null;
  } catch { return null; }
}

function activeFirstStartRecorder(installRoot, processRef) {
  const recorder = (processRef || process)[FIRST_START_RECORDER];
  return recorder && path.resolve(recorder.installRoot) === path.resolve(installRoot) ? recorder.notes : null;
}

function enforceAtStart(storeRoot, options = {}) {
  const installRoot = options.installRoot || path.resolve(__dirname, "..", "..", "..");
  const guardPath = options.guardPath || path.join(installRoot, "tools", "lu-update", "guard.js");
  const exit = options.exit || ((code) => process.exit(code));
  const write = options.write || ((text) => process.stderr.write(text));
  if (!fs.existsSync(guardPath)) return { ok: true, skipped: true };
  let result;
  try {
    result = require(guardPath).checkServerStart({
      installRoot,
      worldPath: storeRoot ? path.join(storeRoot, WORLD_FILE_NAME) : null,
      journalOnly: options.journalOnly === true,
    });
    // Fast-class first-start verification (fw5 sec 2.4): while a fingerprint-lineage update is
    // pending, the world's file identity and bytes are checked here, before the store opens
    // and before a fresh world could be initialized. A refusal writes nothing. On success the
    // attempt record is written and the detached watcher is spawned (works with every
    // launcher), and the process records its own exit for the watcher to act on.
    if (result.ok && !options.journalOnly && pendingFastReceipt(installRoot)) {
      let firstStart;
      try {
        firstStart = require(path.join(installRoot, "tools", "lu-update", "firstStart.js"));
      } catch (error) {
        write(`[LU update] Refusing to start. A fast-class update is waiting for its first start, but the ` +
          `first-start verification module could not be loaded (${error && error.message}). This start changed ` +
          `nothing. Repair the LU release, or undo the update with 'node tools/lu-update.js undo-update'.\n`);
        exit(1);
        return { ok: false, code: "FIRST_START_MODULE_MISSING" };
      }
      const verified = firstStart.enforceFirstStartPending(installRoot, {
        worldPath: storeRoot ? path.join(storeRoot, WORLD_FILE_NAME) : null,
        processRef: options.processRef,
        spawnWatcher: options.spawnWatcher,
      });
      if (!verified.ok) {
        write(`[LU update] Refusing to start. ${verified.message}\n`);
        exit(1);
        return { ok: false, code: verified.code, message: verified.message, firstStartRefused: true };
      }
      if (verified.watcherNote) write(`[LU update] ${verified.watcherNote}\n`);
      result = { ...result, firstStart: { nonce: verified.nonce, verified: verified.verified } };
    }
    // Only the guard of a contract-aware release can authorize first genesis.
    // Its offline helper fences and rechecks the missing world before creating
    // the baseline and persistent identity, still before gameStore opens.
    if (result.ok && result.fresh === true) {
      const initialize = options.initializeFreshWorld || require(path.join(installRoot, "tools/lu-update/worldUpgrade.js")).initializeFreshWorld;
      const initialized = initialize({ dbPath: storeRoot ? path.join(storeRoot, WORLD_FILE_NAME) : null, codeRoot: installRoot });
      if (!initialized || initialized.ok !== true) throw new Error("Fresh-world baseline initialization was refused");
      result = { ...result, initializedWorld: initialized };
    }
  } catch (error) {
    // Fail closed: the guard exists to refuse a start during an unfinished restore/update or on a
    // world newer than the code, so an error in the guard must not remove that protection.
    write(`[LU update] Refusing to start. The start guard could not run (${error && error.message}). `
      + `Fix or restore tools/lu-update/guard.js, or run "node tools/lu-update.js status".\n`);
    exit(1);
    return { ok: false, error: true };
  }
  if (result.ok) return result;
  write(`[LU update] Refusing to start. ${result.message}\n`);
  exit(1);
  return result;
}

// Called only from the real listener's "listening" callback, before ticking.
// A normal boot with no pending upgrade does not inspect or modify world data.
async function publishAfterBind(options = {}) {
  const installRoot = options.installRoot || path.resolve(__dirname, "..", "..", "..");
  const pending = path.join(installRoot, "_local/lu-update/world-upgrade-pending.json");
  if (!fs.existsSync(pending)) return { ok: true, skipped: true, reason: "no-pending-upgrade" };
  try {
    const readiness = require(path.join(installRoot, "tools/lu-update/worldReadiness.js"));
    // This is the process origin, not the wall time when a paused old process
    // finally reaches its listener after an update has already committed.
    const bootStartedAt = options.bootStartedAt === undefined
      ? new Date(require("node:perf_hooks").performance.timeOrigin).toISOString() : options.bootStartedAt;
    const observation = { ...options, bootStartedAt };
    const prepared = readiness.prepareReady(installRoot, observation);
    if (!prepared.ok || prepared.skipped) {
      // A refused prepareReady (startup error, guard/contract mismatch) is red evidence for a
      // first start; recorded first, before the caller logs it and the server keeps running.
      if (!prepared.ok) {
        const refusedRecorder = activeFirstStartRecorder(installRoot, options.processRef);
        if (refusedRecorder) refusedRecorder.noteReadyRefused(prepared.code);
      }
      return prepared;
    }
    // This is runtime-owned state, not an offline SQLite write beside the
    // engine's journal. Readiness is published only after its actual flush ack.
    const repository = options.repository || require("../modApi").tableRepository.createTableRepository("in-space", { strict: true });
    const written = repository.write(prepared.table, prepared.witnessPath, prepared.witness);
    if (!written || written.success !== true) throw new Error(written?.errorMsg || "Post-boot witness write refused");
    const handoff = repository.flushTableAsync(prepared.table, { queue: true, syncFallback: false });
    if (!handoff || handoff.success === false && !handoff.pending && !handoff.pendingDirty && !handoff.blocked) {
      throw new Error(handoff?.errorMsg || "Post-boot witness flush refused");
    }
    const completion = repository.waitForTableFlush(prepared.table);
    if (!completion || typeof completion.then !== "function") throw new Error("Post-boot witness durable acknowledgment unavailable");
    const timeoutMs = Number.isSafeInteger(options.witnessTimeoutMs) && options.witnessTimeoutMs > 0
      ? Math.min(options.witnessTimeoutMs, 30_000) : 30_000;
    let timer;
    try {
      await Promise.race([
        completion.then(result => {
          if (result === false || result && (result.success === false || result.pending || result.pendingDirty || result.blocked)) {
            throw new Error("Post-boot witness did not settle durably");
          }
        }),
        new Promise((_resolve, reject) => { timer = setTimeout(() => reject(new Error("Post-boot witness durable acknowledgment timed out")), timeoutMs); }),
      ]);
    } finally { clearTimeout(timer); }
    const listenerBound = typeof options.isListenerBound === "function" ? options.isListenerBound() === true : options.listenerBound;
    const published = readiness.publishReady(installRoot, { ...observation, listenerBound, witness: prepared.witness });
    // First-start evidence (fw5 sec 2.4): a published ready receipt is GREEN evidence; a
    // refused publish is red evidence even when the process keeps running. Both are recorded
    // for the watcher in the exit record this process writes when it ends.
    const recorder = activeFirstStartRecorder(installRoot, options.processRef);
    if (recorder) {
      if (published.ok && published.ready) recorder.noteReady(published.receipt && published.receipt.readyAt);
      else if (!published.ok) recorder.noteReadyRefused(published.code);
    }
    return published;
  } catch (error) {
    const recorder = activeFirstStartRecorder(installRoot, options.processRef);
    if (recorder) recorder.noteReadyRefused("LU_WORLD_READY_BRIDGE_FAILED");
    return { ok: false, code: "LU_WORLD_READY_BRIDGE_FAILED", message: error.message };
  }
}

// UPD-08: a FULL-class update whose readiness publish was refused must not leave the server
// playing with the update pending forever (the next `update` would refuse PREVIOUS_UPDATE_PENDING
// and nobody was told). It stops here with the reason and the way out. A fast-class first start
// (an active first-start recorder) is NOT stopped here: its watcher already rolls it back.
function stopOnRefusedReadiness(readiness, options = {}) {
  if (!readiness || readiness.ok !== false) return { stopped: false };
  const installRoot = options.installRoot || path.resolve(__dirname, "..", "..", "..");
  if (activeFirstStartRecorder(installRoot, options.processRef)) return { stopped: false, fast: true };
  // LU start-up did not run on purpose (LU off, env switch; a start-up that threw still stops): the update cannot be confirmed, but a
  // healthy server must not exit on every start. Keep the warning, say what to do.
  if (options.bootOutcome && options.bootOutcome.ran === false && !options.bootOutcome.error) {
    (options.write || ((text) => process.stderr.write(text)))("[LU update] LU is off, so this update cannot be confirmed; turn LU on and restart, or run 'node tools/lu-update.js undo-update'.\n");
    return { stopped: false, luOff: true };
  }
  const exit = options.exit || ((code) => process.exit(code));
  const write = options.write || ((text) => process.stderr.write(text));
  write(`[LU update] Stopping. The new LU release could not confirm its world is ready (${readiness.code || "refused"}: ${readiness.message || "no reason given"}). ` +
    "The update is still pending and its pre-update backup is kept. Run 'node tools/lu-update.js status' to see it, " +
    "then 'node tools/lu-update.js undo-update' to go back, or fix the cause and start again.\n");
  exit(1);
  return { stopped: true };
}

module.exports = { enforceAtStart, publishAfterBind, stopOnRefusedReadiness };
