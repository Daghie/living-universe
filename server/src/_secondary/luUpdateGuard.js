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

// The readiness check reads the save this process is writing: with the server's own SQLite library, never a second one
// (tools/lu-update/worldReadiness.js says why).
function openWorldReadOnly(file) { return new (require("better-sqlite3"))(file, { readonly: true, fileMustExist: true }); }

// A read that failed is not a refusal: it is asked again, about 60 s in all. An answer, good or bad, counts at once; after a good one the 60 s start anew.
// stopped(): the player stopped the game meanwhile. The save may be closing: it is not read again.
const READ_AGAIN = Object.freeze({ limitMs: 60_000, waitsMs: Object.freeze([1000, 2000, 4000, 8000, 15_000]) });
function readAgain({ limitMs = READ_AGAIN.limitMs, waitsMs = READ_AGAIN.waitsMs, sleep, nowMs, write } = {}, stopped = () => false) {
  const pause = sleep || (ms => new Promise(resolve => setTimeout(resolve, ms)));
  const now = nowMs || (() => require("node:perf_hooks").performance.now());
  const say = write || (text => process.stderr.write(text));
  let since = null, asked = 1;
  return async function again(first, ask) {
    let result = first;
    while (!result.ok && result.fault) {
      since ??= now();
      const spent = now() - since, left = limitMs - spent;
      if (left <= 0) {
        const seconds = Math.round(spent / 1000);
        return { ...result, message: `${result.message}; read ${asked} times in ${seconds} s`, fault: { ...result.fault, asked, seconds } };
      }
      say(`[LU update] The world could not be read for the readiness check: ${result.message}. Reading it again.\n`);
      await pause(Math.min(waitsMs[Math.min(asked - 1, waitsMs.length - 1)], left));
      if (stopped()) return result;
      asked += 1;
      result = ask();
    }
    if (result.ok) { since = null; asked = 1; }
    return result;
  };
}

// A game stopped before the check had its answer refused nothing: nothing is noted, the update stays pending and the next start
// asks again. A process that ends badly is still red by its exit code (firstStart.js classifyExit).
const STOPPED = Object.freeze({ ok: false, stopped: true, code: "LU_WORLD_CHECK_STOPPED",
  message: "The game was stopped before the check of the updated world was done. The next start checks it again." });

// A start that is only slow refused nothing either: the check waits until the AI pilots are up and saved, and then asks as
// strictly as ever. The caller goes on (the passes that finish the start need the game to tick); `later` is that check.
const LATER_POLL_MS = 1_000;
const WITNESS_TIMED_OUT = "Post-boot witness durable acknowledgment timed out";
// A witness waiting for its save is not read and written anew while it is this young (its time is the ready time).
const WITNESS_FRESH_MS = 60_000;
const notYet = (message, reason) => Object.assign(new Error(message), { notYet: true, reason });
// While it waits, the line is said again this often, with what it waits for. No cap: nothing is stopped.
const SAY_AGAIN_MS = 5 * 60_000;
const WAITING_FOR = Object.freeze({ start: "the AI pilots are still starting", writing: "a save is still being written",
  refused: "a save was refused and is being tried again" });
// quick: a quick update's first start has a watcher, and that one has its own not-ready time (firstStart.js).
function waitingFor(why, later, quick) {
  return { ok: false, waiting: true, code: "LU_WORLD_CHECK_WAITING", later, message: `The updated world is not checked yet (${why}). ` +
    "It is checked when the AI pilots are up and saved. If you stop the game before that, the update stays pending and " +
    "the next start checks it again." + (quick ? " But if it is still not checked after 15 minutes (or 3 times your last " +
    "start) and you then stop the game, the update is undone; what you played is kept in a safety backup." : "") };
}

// Waits for the witness written just now. A save that is only slow throws `notYet`; a refused one throws as it is.
async function witnessSaved(repository, table, options, later) {
  if (later && typeof repository.flushTableDurable === "function") {
    // The game ticks by now and keeps writing this table, so "clean" may never come: ask for the writes made so far.
    const result = await repository.flushTableDurable(table);
    if (result && result.success === true) return;
    const refused = (options.blockedTables || (() => require("../modApi").gameStore.getBlockedTables()))().includes(table);
    if (refused) throw new Error(`the save of ${table} was refused`);
    if (result && (result.busy === true || result.errorMsg === "TABLE_FLUSH_HELD")) {
      // Busy without a timeout: this write was refused for now, not merely slow.
      throw notYet(WITNESS_TIMED_OUT, result.busy === true && result.timedOut !== true ? "refused" : "writing");
    }
    throw new Error(`Post-boot witness did not settle durably (${result && result.errorMsg})`);
  }
  const handoff = repository.flushTableAsync(table, { queue: true, syncFallback: false });
  if (!handoff || handoff.success === false && !handoff.pending && !handoff.pendingDirty && !handoff.blocked) {
    throw new Error(handoff?.errorMsg || "Post-boot witness flush refused");
  }
  const completion = repository.waitForTableFlush(table);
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
      new Promise((_resolve, reject) => { timer = setTimeout(() => reject(notYet(WITNESS_TIMED_OUT, "writing")), timeoutMs); }),
    ]);
  } finally { clearTimeout(timer); }
}

// The server's own graceful stop (gameStore/ownerProcessShutdown.js), so a running game is saved; else the plain exit.
function stopServer(processRef, code) {
  const owner = processRef[Symbol.for("evejs.gameStore.ownerProcessShutdownInstalled")];
  if (owner) return void owner.shutdownAndExit("LU_UPDATE_NOT_READY", code);
  process.exit(code);
}

// The wait behind `later`. up() gives the start-up as it ended (null: the game is stopping). Never rejects.
async function checkLater({ installRoot, pending, options, stopped, up, check, quick, say, now }) {
  const sleep = options.sleep || ((ms) => new Promise((resolve) => setTimeout(resolve, ms).unref()));
  const write = options.write || ((text) => process.stderr.write(text));
  let saidAt = now();
  const tell = (reason) => {
    if (now() - saidAt < SAY_AGAIN_MS) return;
    saidAt = now();
    say(`[LU update] Still waiting to check the updated world: ${WAITING_FOR[reason]}.`);
  };
  const exit = options.exit || ((code) => stopServer(options.processRef || process, code));
  const done = (result, bootOutcome) => {
    if (result.stopped) write(`[LU update] ${result.message}${quick ? " (If this start had already run longer than the " +
      "start-check time, the update is undone instead; what you played is kept in a safety backup.)" : ""}\n`);
    else if (result.ready) write("[LU update] The AI pilots are up and saved; the updated world is checked and ready.\n");
    else if (!result.ok) {
      write(`[LU update] NPC world readiness unconfirmed: ${result.message}\n`);
      stopOnRefusedReadiness(result, { installRoot, processRef: options.processRef, exit, write, bootOutcome });
    }
    return result;
  };
  let outcome;
  try {
    for (;;) {
      await sleep(LATER_POLL_MS);
      if (stopped()) return done(STOPPED);
      if (!fs.existsSync(pending)) return { ok: true, skipped: true, reason: "no-pending-upgrade" }; // confirmed or undone meanwhile
      outcome = await up(stopped, tell);
      if (outcome === null || stopped()) return done(STOPPED);
      const result = await check(outcome, true);
      if (!result.notYet) return done(result, outcome);
      tell(result.reason);
    }
  } catch (error) {
    if (stopped()) return done(STOPPED);
    const recorder = activeFirstStartRecorder(installRoot, options.processRef);
    if (recorder) recorder.noteReadyRefused("LU_WORLD_READY_BRIDGE_FAILED", { message: error.message });
    return done({ ok: false, code: "LU_WORLD_READY_BRIDGE_FAILED", message: error.message }, outcome);
  }
}

// Called only from the real listener's "listening" callback, before ticking.
// A normal boot with no pending upgrade does not inspect or modify world data.
async function publishAfterBind(options = {}) {
  const installRoot = options.installRoot || path.resolve(__dirname, "..", "..", "..");
  const pending = path.join(installRoot, "_local/lu-update/world-upgrade-pending.json");
  if (!fs.existsSync(pending)) return { ok: true, skipped: true, reason: "no-pending-upgrade" };
  // The listener was bound when this began and is closed now.
  const stopped = () => options.listenerBound === true && typeof options.isListenerBound === "function" && options.isListenerBound() !== true;
  try {
    const readiness = require(path.join(installRoot, "tools/lu-update/worldReadiness.js"));
    // This is the process origin, not the wall time when a paused old process
    // finally reaches its listener after an update has already committed.
    const bootStartedAt = options.bootStartedAt === undefined
      ? new Date(require("node:perf_hooks").performance.timeOrigin).toISOString() : options.bootStartedAt;
    const say = options.say || ((text) => require("../utils/logger").info(text));
    const now = options.nowMs || (() => require("node:perf_hooks").performance.now());
    // Each whole read of the later check holds the game thread: its time goes in the log.
    const timed = (later, read) => {
      if (!later) return read();
      const from = now();
      try { return read(); } finally { say(`[LU update] checked the saved world in ${Math.round(now() - from)} ms`); }
    };
    let staged = null; // the witness written and still waiting for its save
    // One whole check of the start-up as `bootOutcome` tells it. later: the game ticks by now.
    const check = async (bootOutcome, later) => {
      const observation = { openWorld: openWorldReadOnly, ...options, bootOutcome, bootStartedAt };
      const again = readAgain(options.readAgain, stopped);
      const fresh = Boolean(staged && bootOutcome && bootOutcome.done === true && !bootOutcome.error &&
        Date.now() - Date.parse(staged.witness.bootReadyAt) < WITNESS_FRESH_MS);
      const prepare = () => timed(later, () => readiness.prepareReady(installRoot, observation));
      let prepared = fresh ? staged : prepare();
      if (prepared.fault) prepared = await again(prepared, prepare);
      if (!prepared.ok && stopped()) return STOPPED;
      if (!prepared.ok || prepared.skipped) {
        // A refused prepareReady (startup error, guard/contract mismatch) is red evidence for a
        // first start; recorded first, before the caller logs it and the server keeps running.
        if (!prepared.ok) {
          const refusedRecorder = activeFirstStartRecorder(installRoot, options.processRef);
          if (refusedRecorder) refusedRecorder.noteReadyRefused(prepared.code, prepared);
        }
        return prepared;
      }
      // This is runtime-owned state, not an offline SQLite write beside the
      // engine's journal. Readiness is published only after its actual flush ack.
      const repository = options.repository || require("../modApi").tableRepository.createTableRepository("in-space", { strict: true });
      const written = fresh ? { success: true } : repository.write(prepared.table, prepared.witnessPath, prepared.witness);
      if (!written || written.success !== true) throw new Error(written?.errorMsg || "Post-boot witness write refused");
      try {
        await witnessSaved(repository, prepared.table, options, later);
      } catch (error) {
        if (!error.notYet) throw error;
        staged = prepared;
        return { ok: false, notYet: true, message: error.message, reason: error.reason };
      }
      const publish = () => timed(later, () => readiness.publishReady(installRoot, { ...observation, witness: prepared.witness,
        listenerBound: typeof options.isListenerBound === "function" ? options.isListenerBound() === true : options.listenerBound }));
      let published = publish();
      if (published.fault) published = await again(published, publish);
      if (!published.ok && stopped()) return STOPPED;
      // First-start evidence (fw5 sec 2.4): a published ready receipt is GREEN evidence; a
      // refused publish is red evidence even when the process keeps running. Both are recorded
      // for the watcher in the exit record this process writes when it ends.
      const recorder = activeFirstStartRecorder(installRoot, options.processRef);
      if (recorder) {
        if (published.ok && published.ready) recorder.noteReady(published.receipt && published.receipt.readyAt);
        else if (!published.ok) recorder.noteReadyRefused(published.code, published);
      }
      return published;
    };
    const boot = options.bootOutcome;
    const slow = Boolean(boot && boot.slow === true && typeof boot.whenUp === "function");
    let why = slow ? boot.error : null;
    if (!slow) {
      const result = await check(boot, false);
      if (!result.notYet) return result;
      why = result.message;
    }
    if (stopped()) return STOPPED;
    const quick = Boolean(activeFirstStartRecorder(installRoot, options.processRef));
    return waitingFor(why, checkLater({ installRoot, pending, options, stopped, check, quick, say, now,
      up: slow ? boot.whenUp : async () => boot }), quick);
  } catch (error) {
    if (stopped()) return STOPPED;
    const recorder = activeFirstStartRecorder(installRoot, options.processRef);
    if (recorder) recorder.noteReadyRefused("LU_WORLD_READY_BRIDGE_FAILED", { message: error.message });
    return { ok: false, code: "LU_WORLD_READY_BRIDGE_FAILED", message: error.message };
  }
}

// UPD-08: a FULL-class update whose readiness publish was refused must not leave the server
// playing with the update pending forever (the next `update` would refuse PREVIOUS_UPDATE_PENDING
// and nobody was told). It stops here with the reason and the way out. A fast-class first start
// (an active first-start recorder) is NOT stopped here: its watcher already rolls it back.
function stopOnRefusedReadiness(readiness, options = {}) {
  if (!readiness || readiness.ok !== false) return { stopped: false };
  if (readiness.stopped) return { stopped: false, stopping: true }; // it is stopping and saving already: never exit over that
  if (readiness.waiting) return { stopped: false, waiting: true }; // only slow: checkLater stops it if the answer is no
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
