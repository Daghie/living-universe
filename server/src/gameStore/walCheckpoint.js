"use strict";
const path = require("node:path");
const { Worker } = require("node:worker_threads");

// ONE checkpointer per database file (b29 perf L2). The world process folds the save journal into the
// world file; the wallet and scheduler helpers used to start their own, so three threads folded the same
// file about every 10 s (1.6 GB/h of checkpoint writes against 2.1 GB/h of journal writes, FIND-io 19 Nov).
// Only the world role runs it now. The helpers' connections, and the persistence worker's own, keep SQLite's
// automatic checkpoint as a safety net at SAFETY_PAGES, just above the world checkpointer's threshold (so it normally never
// fires: the checkpointer folds at THRESHOLD_PAGES first), so a folded journal is never folded again early and a stopped world process still cannot grow the file without bound.
// If the world checkpointer fails, the main connection returns to AUTO_PAGES but the persistence worker's connection
// (which does most of the writing) stays at SAFETY_PAGES: the journal can then reach about 120 MB (30,000 pages)
// before SQLite folds it. That is bounded, slower than before, and logged by the fallback warning.
const CHECKPOINT_ROLES = Object.freeze(["world"]);
const COVERED_ROLES = Object.freeze(["world", "wallet", "scheduler"]);
// Cost: the database runs synchronous = NORMAL, which syncs the journal at a fold, so a POWER LOSS or OS crash can lose
// up to ~WINDOW_MS of the newest saves (was 10-30 s with three checkpointers). Never corruption; a killed process loses nothing.
const WINDOW_MS = 90_000;        // fold at least this often (60-120 s) ...
const THRESHOLD_PAGES = 25_000;  // ... or sooner when this many frames wait (~100 MB)
const AUTO_PAGES = 10_000;       // SQLite's own checkpoint where nothing else folds
// F1c (G1-B4 diag): SAFETY_PAGES is the worker/helper connections' RUNAWAY cap, no longer "just above the threshold". At 30,000 a persistence-worker
// commit that crossed it (threshold 25,000 + one npc batch of up to ~19k frames, background fold 2.4-5.3 s) folded the WHOLE WAL inside its COMMIT
// (33 of 33 slow commits in G1-B4, 6-8 s). The background checkpointer folds long before 250,000 (B4 max WAL 47,515); the cap only bounds the file
// if the checkpointer is dead (~1 GB at 4 KB pages). The MAIN connection's fallback after a checkpointer failure keeps a tight cap (FALLBACK_PAGES).
const SAFETY_PAGES = 250_000;
const FALLBACK_PAGES = 30_000;   // main connection after the checkpointer failed (~120 MB): a dead checkpointer still folds soon

// W73 (2 Dec 2026, DESIGN-wal-checkpoint-pacing-W73 option A): the rehearsal measured a fold at 0.44 s fixed + ~0.055 ms/frame, so a fold must be
// sized by the unfolded TAIL it copies (24-120k frames / up to 7.2 s under the F1d total-log rule), not by the whole log. The worker folds when the
// tail reaches TAIL_PAGES, or, while the log is past THRESHOLD_PAGES, once a smaller tail has been quiet FOLD_QUIET_MS (so the last tail is still
// folded to zero and the next write can restart the log - F1d), polled every FOLD_PACE_INTERVAL_MS. Rollback EVEJS_WAL_FOLD_PACE=0 = the F1d/F-CU
// poll exactly: 1,000 ms, fold any tail while the log is at/over the threshold.
const TAIL_PAGES = 1_500;
const FOLD_QUIET_MS = 200;
const FOLD_PACE_INTERVAL_MS = 250;
// 93 P2: the fold gate's starvation bound (see createWalCheckpointer). 5 s of continuous writes is ~10k frames: a
// forced fold then copies a small tail, while the WAL stays far below SAFETY_PAGES 250k.
const GATE_MAX_DEFER_MS = 5_000;
const GATE_MAX_PAGES = 40_000;

// The automatic-checkpoint page count for a connection of this role (what sqliteStore.init sets).
function autocheckpointPages(role = process.env.EVEJS_GAMESTORE_OWNER_ROLE || "standalone",
  setting = process.env.EVEJS_SQLITE_BACKGROUND_CHECKPOINT) {
  return setting !== "0" && COVERED_ROLES.includes(role) ? SAFETY_PAGES : AUTO_PAGES;
}

// The main connection's automatic checkpoint once the checkpointer FAILED (F1b): tight, unlike the worker connections' runaway cap.
function fallbackAutocheckpointPages(role = process.env.EVEJS_GAMESTORE_OWNER_ROLE || "standalone",
  setting = process.env.EVEJS_SQLITE_BACKGROUND_CHECKPOINT) {
  return setting !== "0" && COVERED_ROLES.includes(role) ? FALLBACK_PAGES : AUTO_PAGES;
}

// Keep SQLite's automatic checkpoint until a separate connection is ready.
// Errors restore it: a failed worker must never silently leave WAL maintenance off.
function createWalCheckpointer(db, database, options = {}) {
  const role = process.env.EVEJS_GAMESTORE_OWNER_ROLE || "standalone";
  const setting = process.env.EVEJS_SQLITE_BACKGROUND_CHECKPOINT;
  const foldPace = process.env.EVEJS_WAL_FOLD_PACE !== "0";
  const enabled = options.enabled ?? (setting === "1" || (setting !== "0" && CHECKPOINT_ROLES.includes(role)));
  if (!enabled) return null;
  let worker, closed = false, failed = false, closePromise;
  const status = { mode: "starting", lastCheckpoint: null };
  const warn = options.warn || (error => console.warn(`[SQLiteCheckpoint] automatic fallback: ${error.message}`));
  const restore = () => { if (db.open) db.pragma(`wal_autocheckpoint = ${AUTO_PAGES}`); };
  // F1b (G1-B2 diag): after a worker FAILURE the game thread's connection must not fold the WAL before the persistence worker's own
  // connection does (its threshold is SAFETY_PAGES for the covered roles), or the game thread pays the multi-second fold at a save.
  const restoreFallback = () => { if (db.open) db.pragma(`wal_autocheckpoint = ${fallbackAutocheckpointPages(role, setting)}`); };
  let startupTimer;
  // F1 (G1-B2 diag): a long block of the main thread at boot (cache load) delays the worker's 'ready' MESSAGE past the startup timer, and
  // the timer used to throw a healthy worker away. The worker sets this shared flag BEFORE it posts ready; the timer adopts a flagged worker.
  const readyFlag = new Int32Array(new SharedArrayBuffer(4));
  // 93 P2 (DESIGN F, review F7): fold gating. The persistence worker raises the shared gate while its direct lane has
  // work; a fold started then overlaps a commit (7 Dec: 1.5-6.5 s folds under every slow chunk). Starvation bound: the
  // checkpointer folds anyway after this many ms deferred or once the log reaches these pages, so a continuously busy
  // lane cannot grow the WAL toward SAFETY_PAGES (where a worker COMMIT folds the whole log: 6-8 s).
  const gateMaxDeferMs = Number.isFinite(options.gateMaxDeferMs) ? options.gateMaxDeferMs
    : (Number(process.env.EVEJS_WAL_FOLD_GATE_MAX_DEFER_MS) || GATE_MAX_DEFER_MS);
  const gateMaxPages = Number.isFinite(options.gateMaxPages) ? options.gateMaxPages
    : (Number(process.env.EVEJS_WAL_FOLD_GATE_MAX_PAGES) || GATE_MAX_PAGES);
  function adopt() {
    clearTimeout(startupTimer);
    try { db.pragma("wal_autocheckpoint = 0"); status.mode = "worker"; }
    catch (error) { fail(error); }
  }
  function fail(error) {
    if (closed || failed) return;
    failed = true;
    clearTimeout(startupTimer);
    status.mode = "automatic";
    restoreFallback();
    warn(error);
    worker?.terminate().catch(() => {});
  }
  try {
    const createWorker = options.createWorker || ((file, settings) => new Worker(file, settings));
    worker = createWorker(path.join(__dirname, "walCheckpoint.worker.js"), { workerData: {
      database, intervalMs: options.intervalMs || (foldPace ? FOLD_PACE_INTERVAL_MS : 1000), thresholdPages: options.thresholdPages || THRESHOLD_PAGES,
      maxIntervalMs: options.maxIntervalMs || WINDOW_MS, tailPages: options.tailPages || Number(process.env.EVEJS_WAL_TAIL_PAGES) || TAIL_PAGES,
      quietMs: options.quietMs || FOLD_QUIET_MS, readyFlag,
      foldGate: options.foldGate ? options.foldGate.buffer : null,
      foldGateMaxDeferMs: gateMaxDeferMs, foldGateMaxPages: gateMaxPages,
    } });
    worker.on("message", message => {
      if (closed || failed) return;
      if (message.ready) adopt();
      if (message.checkpoint) status.lastCheckpoint = message.checkpoint;
      if (message.counters) status.counters = message.counters; // LU b29 perf M3
    });
    worker.on("error", fail);
    worker.on("exit", code => fail(new Error(`checkpoint worker exited (${code})`)));
    worker.unref();
    startupTimer = setTimeout(() => {
      if (!closed && !failed && Atomics.load(readyFlag, 0) === 1) return adopt();
      fail(new Error("checkpoint worker startup timed out"));
    }, options.startupTimeoutMs || 60000);
    startupTimer.unref();
  } catch (error) { fail(error); }
  function close() {
    if (closePromise) return closePromise;
    closed = true;
    clearTimeout(startupTimer);
    restore();
    if (!worker || failed) return Promise.resolve();
    closePromise = new Promise(resolve => {
      const timeout = setTimeout(() => { worker.terminate().catch(() => {}); resolve(); }, 2000);
      timeout.unref();
      worker.once("exit", () => { clearTimeout(timeout); resolve(); });
      worker.ref?.();
      worker.postMessage({ close: true });
    });
    return closePromise;
  }
  return { close, getStatus: () => ({ ...status }) };
}

module.exports = { createWalCheckpointer, autocheckpointPages, fallbackAutocheckpointPages, WINDOW_MS, THRESHOLD_PAGES, AUTO_PAGES, SAFETY_PAGES, FALLBACK_PAGES, TAIL_PAGES, FOLD_QUIET_MS, FOLD_PACE_INTERVAL_MS, GATE_MAX_DEFER_MS, GATE_MAX_PAGES };
