"use strict";
const { parentPort, workerData, threadId } = require("node:worker_threads");
const { performance } = require("node:perf_hooks");
const fs = require("node:fs");
const path = require("node:path");
const Database = require("better-sqlite3");
const db = new Database(workerData.database, { fileMustExist: true, timeout: 0 });
db.pragma("wal_autocheckpoint = 0");
db.pragma("synchronous = NORMAL");
if (db.pragma("journal_mode", { simple: true }) !== "wal") throw new Error("checkpoint worker requires WAL mode");
let lastCheckpointAt = performance.now();
const directory = `${workerData.database}.diagnostics`;
const file = path.join(directory, `${process.pid}-${threadId}-${Date.now()}-checkpoints.jsonl`);
// LU b29 perf M3: cumulative counters of this checkpointer. The owner's status gets them with
// every checkpoint; once a minute they are also appended here, so the helper processes'
// (wallet, scheduler) share is visible without their own telemetry.
const counters = { role: process.env.EVEJS_GAMESTORE_OWNER_ROLE || "standalone", pid: process.pid,
  checkpoints: 0, framesCopied: 0, maximumFramesPerFold: 0, busyCheckpoints: 0, lockBusy: 0, elapsedMs: 0, maximumElapsedMs: 0,
  catchupRounds: 0, catchupResets: 0, catchupCapHits: 0, cleanFoldNoReset: 0,
  // 93 P2: folds a raised gate held off, and folds the starvation bound forced while it was still raised.
  gateDeferred: 0, gateForced: 0 };
// 93 P2 (DESIGN F / review F7): the persistence worker raises slot 0 while its direct lane has work. A fold must not
// START then (it overlaps a commit and makes a 0.3 s chunk 5.5 s), but it cannot wait forever: after
// GATE_MAX_DEFER_MS deferred, or once the log reaches GATE_MAX_PAGES, fold anyway (the starvation bound).
// No gate buffer (a helper process, an old controller, a test that writes only on the main connection) = no gating.
const foldGate = workerData.foldGate ? new Int32Array(workerData.foldGate) : null;
const GATE_MAX_DEFER_MS = Number(workerData.foldGateMaxDeferMs) >= 0 ? Number(workerData.foldGateMaxDeferMs) : 5000;
const GATE_MAX_PAGES = Number(workerData.foldGateMaxPages) > 0 ? Number(workerData.foldGateMaxPages) : 40000;
let gateSince = 0;
let gateWarnedAt = -Infinity;
// LU stock seam (port 261126.2, F-CU 'fold catch-up'; R33 C1-C5; rollback EVEJS_WAL_FOLD_CATCHUP=0 = no quick re-polls; with W73's pace on the
// regular poll is 250 ms, with pace off it is the 1 s poll). During the post-boot write burst
// (~2k frames/s of mining re-seed rows, npc batches and helper writes) every long fold (4-7.5 s) ends with a fresh tail written while it ran, and the next
// fold waited for the next 1 s poll, by which time more frames had landed: no fold ended with NOTHING left until the write rate dipped (~50 s), and the WAL
// restarts (and journal_size_limit truncates it) only when a writer BEGINS while every frame is already folded. So after a fold that STARTED at
// log >= threshold, when the log grew while it ran and a tail is left, re-poll after CATCHUP_DELAY_MS instead of waiting for the interval: each tail fold is
// small (fold throughput 7-19k frames/s against ~2k frames/s written), so within a few rounds a fold ends with nothing left and the next commit restarts the log.
// Bounded: at most CATCHUP_MAX_ROUNDS quick re-polls per episode (the cap is counted and WARNs at most once a minute); an episode ends when a poll finds
// nothing left to fold or the log restarted (catchupResets); a close clears the pending timer. Nothing but this thread's poll scheduling changes.
const CATCHUP_ENABLED = process.env.EVEJS_WAL_FOLD_CATCHUP !== "0";
const CATCHUP_DELAY_MS = 25;
const CATCHUP_MAX_ROUNDS = 40;
let catchupTimer = null;
let catchupEpisodeRounds = 0;
let catchupEpisodeActive = false;
let lastSeenLog = 0;
let capWarnedAt = -Infinity;
// W73 (design DESIGN-wal-checkpoint-pacing-W73 option A, 2 Dec 2026): the fold's work is the UNFOLDED TAIL at its start, not the whole log.
// The rehearsal (update-followup1-rehearse-0f647220e) measured 1,519 PASSIVE folds in 63 min at 0.44 s fixed + ~0.055 ms/frame, each starting on
// whatever backlog the 1 s poll and the previous fold left (up to ~120k frames / 7.2 s), and 10 of 12 slow mining txns plus a 1,730 ms npc commit
// overlapped those windows. So fold when the tail reaches TAIL_PAGES; while the log is past the threshold also fold a smaller tail once it has been
// QUIET_MS without changing (so the last tail is still folded to zero - F1d's restart requirement), and keep the 90 s max interval; after a fold
// that leaves a tail, re-poll in 25 ms so the next fold starts on a small tail. Rollback EVEJS_WAL_FOLD_PACE=0: the F1d/F-CU poll exactly.
const FOLD_PACE = process.env.EVEJS_WAL_FOLD_PACE !== "0";
const TAIL_PAGES = Number(workerData.tailPages) || 1500;
const FOLD_QUIET_MS = Number(workerData.quietMs) || 200;
let lastTailFrames = -1;
let tailSteadyAt = 0;
// cleanFoldNoReset (coord add-on, counter only): a fold ended with EVERY frame folded, a writer then committed, and the log did not restart = a reader still held an older
// snapshot. cleanFoldLog is the log length at such a fold's end until the next poll tells which way it went.
let cleanFoldLog = null;
function endCatchupEpisode() {
  catchupEpisodeActive = false;
  catchupEpisodeRounds = 0;
}
function scheduleCatchup() {
  if (catchupTimer) return;
  if (catchupEpisodeRounds >= CATCHUP_MAX_ROUNDS) {
    counters.catchupCapHits += 1;
    endCatchupEpisode();
    if (performance.now() - capWarnedAt >= 60000) {
      capWarnedAt = performance.now();
      console.warn(`[SQLiteCheckpoint] fold catch-up reached its ${CATCHUP_MAX_ROUNDS}-round cap: writes keep landing during every fold; the interval poll continues (cap hits ${counters.catchupCapHits})`);
    }
    return;
  }
  catchupEpisodeActive = true;
  catchupEpisodeRounds += 1;
  counters.catchupRounds += 1;
  catchupTimer = setTimeout(() => { catchupTimer = null; poll(); }, CATCHUP_DELAY_MS);
}
const countersMs = Number(process.env.EVEJS_SQLITE_CHECKPOINT_COUNTERS_MS ?? 60000);
function writeCounters() {
  const record = { event: "counters", at: new Date().toISOString(), ...counters };
  parentPort.postMessage({ counters: record });
  if (process.env.EVEJS_SQLITE_WRITE_DIAGNOSTICS === "0") return;
  try {
    fs.mkdirSync(directory, { recursive: true });
    require("./writeDiagnostics").appendRecord(file, { threadId, ...record });
  } catch (_) { /* Diagnostic I/O must not disable checkpoint maintenance. */ }
}
function poll() {
  try {
    // File size is allocated capacity, not the current logical WAL length.
    // NOOP reads SQLite's counters without copying or syncing pages.
    const pending = db.pragma("wal_checkpoint(NOOP)")[0];
    // F-CU episode bookkeeping: a log shorter than the last one seen = the WAL restarted (the goal of the catch-up); nothing left to fold = the episode is over.
    const logBefore = lastSeenLog;
    lastSeenLog = Number(pending.log) || 0;
    if (cleanFoldLog !== null) {
      if (pending.log < cleanFoldLog) cleanFoldLog = null;                                   // restarted: as intended
      else if (pending.log > cleanFoldLog) { counters.cleanFoldNoReset += 1; cleanFoldLog = null; }   // a writer appended to the old log
    }
    if (catchupEpisodeActive && pending.log < logBefore) { counters.catchupResets += 1; endCatchupEpisode(); }
    if (catchupEpisodeActive && pending.log <= pending.checkpointed) endCatchupEpisode();
    if (pending.log <= pending.checkpointed || pending.log < 0) return;
    // W73 tail pacing (see the FOLD PACE block above): the fold decision uses the unfolded tail and how long it has been still.
    const now = performance.now();
    const tailFrames = Math.max(0, Number(pending.log) - Number(pending.checkpointed));
    if (tailFrames !== lastTailFrames) { lastTailFrames = tailFrames; tailSteadyAt = now; }
    const sinceFold = now - lastCheckpointAt;
    if (FOLD_PACE) {
      const quiet = now - tailSteadyAt >= FOLD_QUIET_MS;
      if (tailFrames < TAIL_PAGES && !(Number(pending.log) >= workerData.thresholdPages && quiet) && sinceFold < workerData.maxIntervalMs) return;
    } else if (pending.log < workerData.thresholdPages && sinceFold < workerData.maxIntervalMs) return;
    // 93 P2: the fold is due, but not while the persistence worker's direct lane has work. Defer; the interval poll
    // retries. Starvation bound: after GATE_MAX_DEFER_MS, or at GATE_MAX_PAGES of unfolded tail, fold anyway (bounded WAL).
    if (foldGate !== null && Atomics.load(foldGate, 0) !== 0) {
      if (gateSince === 0) gateSince = now;
      const deferredMs = now - gateSince;
      if (deferredMs < GATE_MAX_DEFER_MS && tailFrames < GATE_MAX_PAGES) { counters.gateDeferred += 1; return; }
      counters.gateForced += 1;
      gateSince = 0;                     // a fresh deferral window after the forced fold
      if (now - gateWarnedAt >= 60000) {
        gateWarnedAt = now;
        console.warn(`[SQLiteCheckpoint] fold gate starved after ${Math.round(deferredMs)} ms (tail ${tailFrames} frames, cap ${GATE_MAX_PAGES}): folding while the direct lane is busy`);
      }
    } else gateSince = 0;
    const startedAt = new Date().toISOString(), start = performance.now();
    const result = db.pragma("wal_checkpoint(PASSIVE)")[0];
    lastCheckpointAt = performance.now();
    // W73 diag (design Q4 'max frames copied/fold', Q2's missing frame field): frames copied by THIS fold, and the tail it started on.
    const framesDelta = Math.max(0, (Number(result.checkpointed) || 0) - Math.max(0, Number(pending.checkpointed) || 0));
    const checkpoint = { startedAt, elapsedMs: Math.round(lastCheckpointAt - start), framesDelta,
      tailBefore: Math.max(0, Number(pending.log) - Number(pending.checkpointed)), ...result };
    counters.checkpoints += 1;
    counters.framesCopied += framesDelta;
    counters.maximumFramesPerFold = Math.max(counters.maximumFramesPerFold, framesDelta);
    if (result.busy) counters.busyCheckpoints += 1;
    counters.elapsedMs += checkpoint.elapsedMs;
    counters.maximumElapsedMs = Math.max(counters.maximumElapsedMs, checkpoint.elapsedMs);
    lastSeenLog = Number(result.log) || lastSeenLog;
    cleanFoldLog = !result.busy && Number(result.log) > 0 && Number(result.log) === Number(result.checkpointed) ? Number(result.log) : null;
    // F-CU (rollback path): the fold started at/over the threshold, the log grew while it ran and a tail is left -> quick re-poll.
    // W73 pace: a fold that leaves ANY tail (it also folds tails below the threshold) gets the same 25 ms re-poll, so the next fold starts on
    // a small tail instead of waiting out the interval. Both are bounded by the F-CU round cap and the interval poll continues after it.
    if (CATCHUP_ENABLED && !result.busy && Number(result.log) > Number(result.checkpointed) &&
        (FOLD_PACE || (Number(pending.log) >= workerData.thresholdPages && Number(result.log) > Number(pending.log)))) scheduleCatchup();
    parentPort.postMessage({ checkpoint, counters: { ...counters } });
    if (checkpoint.elapsedMs >= 1000 && process.env.EVEJS_SQLITE_WRITE_DIAGNOSTICS !== "0") {
      try {
        fs.mkdirSync(directory, { recursive: true });
        require("./writeDiagnostics").appendRecord(file, { event: "checkpoint", pid: process.pid, threadId, ...checkpoint });
      } catch (_) { /* Diagnostic I/O must not disable checkpoint maintenance. */ }
    }
  } catch (error) {
    if (error.code !== "SQLITE_BUSY") throw error;
    // Another connection is checkpointing or resetting the WAL. Retry later.
    counters.lockBusy += 1;
  }
}
const timer = setInterval(poll, workerData.intervalMs);
const countersTimer = countersMs > 0 ? setInterval(writeCounters, countersMs) : null;
parentPort.on("message", message => {
  if (!message.close) return;
  clearInterval(timer);
  if (catchupTimer) { clearTimeout(catchupTimer); catchupTimer = null; }
  cleanFoldLog = null;
  endCatchupEpisode();
  if (countersTimer) { clearInterval(countersTimer); writeCounters(); }
  db.close();
  parentPort.close();
});
// F1: tell the main thread through shared memory first - its event loop may be blocked for a long time (boot) before it reads the message.
if (workerData.readyFlag) { Atomics.store(workerData.readyFlag, 0, 1); Atomics.notify(workerData.readyFlag, 0); }
parentPort.postMessage({ ready: true });
