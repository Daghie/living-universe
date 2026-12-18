"use strict";

/**
 * MAIN-THREAD STALL WATCHDOG (N1, 15 Dec 2026: a 30 s whole-server freeze the log could not name).
 *
 * The ledger (mainThreadBlockLedger.js) records a wrapped run only AFTER it returns, so a run that holds the
 * thread leaves nothing until it ends -- and a 30 s one was never named. This module is the other half: a worker
 * thread that watches
 *   - a HEARTBEAT the game thread beats from a 250 ms timer (stale = the loop is not running), and
 *   - a MARKER the ledger sets around every wrapped timer, measured phase (Monitor routes) and, as "context",
 *     the economy pulse stage in progress.
 * When the heartbeat is older than the threshold it writes ONE WARN line straight to stderr (the game thread
 * cannot log while blocked) naming the marker, then samples the marker while the block lasts; when the loop
 * recovers the episode summary (length, labels seen most) is handed to the game thread, which logs it normally.
 *
 * Cost on the game thread: a wrapped run does two Int32 stores (Atomics) and a table lookup; the heartbeat is one
 * store per 250 ms. Nothing is allocated per run once a label exists.
 */

const { Worker } = require("worker_threads");

const UNWRAPPED = "(unwrapped)";
const DEFAULT_THRESHOLD_MS = 5000;

// Shared state: Int32 [exact marker id, pulse-context id]; Float64 [heartbeat epoch ms].
const markers = new Int32Array(new SharedArrayBuffer(8));
const beat = new Float64Array(new SharedArrayBuffer(8));
const ids = new Map(); // label -> id (1-based)
const labels = [null];
let sink = null; // set by start(): (id, label) => void, so the worker learns each label before it can be sampled

function idOf(label) {
  let id = ids.get(label);
  if (id === undefined) {
    id = labels.length;
    labels.push(label);
    ids.set(label, id);
    if (sink) sink(id, label);
  }
  return id;
}

// Marks `label` as the code now holding the thread; returns the previous marker for leave().
function enter(label) {
  const previous = Atomics.load(markers, 0);
  Atomics.store(markers, 0, idOf(label));
  return previous;
}
function leave(previous) { Atomics.store(markers, 0, previous); }

// Pulse-stage context: set while a stage is running (it may await, so it is context, not proof). Returns previous.
function enterContext(label) {
  const previous = Atomics.load(markers, 1);
  Atomics.store(markers, 1, idOf(label));
  return previous;
}
function leaveContext(previous) { Atomics.store(markers, 1, previous); }

const WORKER_SOURCE = `
const { parentPort, workerData } = require("worker_threads");
const fs = require("fs");
const { markers, beat, thresholdMs, pollMs, echo } = workerData;
const names = [null];
let episode = null;
parentPort.on("message", (m) => { names[m.id] = m.label; });
function currentLabel() {
  const exact = Atomics.load(markers, 0);
  if (exact) return names[exact] || ("#" + exact);
  const context = Atomics.load(markers, 1);
  return context ? (names[context] || ("#" + context)) : "${UNWRAPPED}";
}
setInterval(() => {
  const now = Date.now();
  const last = beat[0];
  if (!episode) {
    if (last > 0 && now - last >= thresholdMs) {
      const label = currentLabel();
      episode = { lastBeat: last, firstLabel: label, firstBlockedMs: now - last, counts: new Map([[label, 1]]) };
      if (echo) {
        try {
          fs.writeSync(2, "[MainThreadWatchdog] WARN game thread blocked " + Math.round(now - last) + " ms; running: " + label + "\\n");
        } catch (_) {}
      }
    }
    return;
  }
  if (beat[0] !== episode.lastBeat) {
    const blockedMs = beat[0] - episode.lastBeat;
    const top = [...episode.counts.entries()].sort((a, b) => b[1] - a[1]).slice(0, 5).map(([label, samples]) => ({ label, samples }));
    parentPort.postMessage({ firstLabel: episode.firstLabel, firstBlockedMs: Math.round(episode.firstBlockedMs), blockedMs: Math.round(blockedMs), top });
    episode = null;
    return;
  }
  const label = currentLabel();
  episode.counts.set(label, (episode.counts.get(label) || 0) + 1);
}, pollMs);
`;

let running = null;

/**
 * Starts the watchdog. Returns { stop }. A second start returns the running one.
 * onReport(report) runs on the game thread once a blocked episode has ended.
 */
function start(options = {}) {
  if (running) return running;
  const thresholdMs = Number(options.thresholdMs) > 0 ? Number(options.thresholdMs) : DEFAULT_THRESHOLD_MS;
  const pollMs = Math.max(10, Number(options.pollMs) || Math.min(500, Math.floor(thresholdMs / 4)));
  const heartbeatMs = Math.max(10, Number(options.heartbeatMs) || 250);
  const onReport = typeof options.onReport === "function" ? options.onReport : () => {};
  const worker = new Worker(WORKER_SOURCE, {
    eval: true,
    workerData: { markers, beat, thresholdMs, pollMs, echo: options.echo !== false },
  });
  worker.unref();
  worker.on("message", (report) => { try { onReport(report); } catch (_) { /* diagnostics only */ } });
  worker.on("error", () => { /* a dead watchdog must never touch the server */ });
  // The worker learns labels as they are first seen (and the ones that existed before start).
  sink = (id, label) => worker.postMessage({ id, label });
  labels.forEach((label, id) => { if (label) worker.postMessage({ id, label }); });
  beat[0] = Date.now();
  const timer = setInterval(() => { beat[0] = Date.now(); }, heartbeatMs);
  timer.unref();
  running = {
    stop() {
      clearInterval(timer);
      sink = null;
      beat[0] = 0;
      worker.terminate();
      running = null;
    },
  };
  return running;
}

module.exports = { start, enter, leave, enterContext, leaveContext, UNWRAPPED, DEFAULT_THRESHOLD_MS };
