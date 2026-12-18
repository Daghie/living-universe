"use strict";

// b29 perf L1 (plan 19 Nov; FIND-ram R1): a full garbage collection at fixed points of start-up.
//
// A 5,000-pilot world reaches 5.2-6.1 GB (anon 5.2 GB) while starting and settles at 3.4 GB after the first major
// collection: about 2 GB of that peak is garbage V8 has not been asked to clean yet (the 468 MB of parsed static
// JSON, the population plan, the first save). V8 only collects when the heap nears its 8 GB limit, so the peak
// lands in the 6 GB test slice. This runs ONE full collection at each named point, once per process:
//   preload              right after the static tables are loaded (bootstrap.js)
//   living-universe      right after the population is recovered or created and saved (livingUniverseRuntime)
//   boot-complete        30 s after the listener is up (bootstrap.js), the last of the start-up garbage;
//                        skipped (and logged) when a player session is in space at that moment
// Each pause (about 1-3 s while nobody is playing) is logged with heap and RSS before and after, so a run can
// show what it bought. Needs no node flag: `--expose-gc` is switched on at run time. EVEJS_BOOT_GC=0 turns it
// all off (it is also off under `node --test`). Nothing here changes what the server does, only when memory is returned.

const v8 = require("node:v8");
const vm = require("node:vm");

const MB = 1024 * 1024;

function runtimeGc() {
  if (typeof global.gc === "function") return global.gc;
  try {
    v8.setFlagsFromString("--expose-gc");
    const gc = vm.runInNewContext("gc");
    return typeof gc === "function" ? gc : null;
  } catch (_error) {
    return null;
  }
}

function createBootGc(options = {}) {
  const env = options.env || process.env;
  const log = options.log || { info() {}, warn() {} };
  const memory = options.memory || (() => ({ heapUsed: process.memoryUsage().heapUsed, rss: process.memoryUsage().rss }));
  const clock = options.clock || (() => Number(process.hrtime.bigint()) / 1e6);
  // Off under `node --test` (NODE_TEST_CONTEXT): a unit test that starts the population must not pay a collection;
  // EVEJS_BOOT_GC=1 turns it on there on purpose.
  const enabled = options.enabled ?? (env.EVEJS_BOOT_GC === "1" || (env.EVEJS_BOOT_GC !== "0" && !env.NODE_TEST_CONTEXT));
  // True while a player session is in a space scene: the later, delayed collection then skips (a 1-3 s hitch
  // must not land on somebody flying). The two start-up points run before anyone can be in space.
  const playerInSpace = options.playerInSpace || (() => false);
  const done = new Set();
  let gc;

  // One collection for this label, ever. Returns what it measured, or null (disabled, repeated, no gc function).
  function collect(label) {
    if (!enabled || done.has(label)) return null;
    done.add(label);
    if (gc === undefined) gc = options.gc === undefined ? runtimeGc() : options.gc;
    if (!gc) { log.warn(`[BootGc] ${label}: no gc function; skipped`); return null; }
    const before = memory();
    const startedAt = clock();
    try { gc(); } catch (error) { log.warn(`[BootGc] ${label}: ${error.message}`); return null; }
    const pauseMs = Math.round(clock() - startedAt);
    const after = memory();
    const result = { label, pauseMs, heapBeforeMB: Math.round(before.heapUsed / MB), heapAfterMB: Math.round(after.heapUsed / MB),
      rssBeforeMB: Math.round(before.rss / MB), rssAfterMB: Math.round(after.rss / MB) };
    log.info(`[BootGc] ${label} pauseMs=${pauseMs} heapMB ${result.heapBeforeMB}->${result.heapAfterMB} rssMB ${result.rssBeforeMB}->${result.rssAfterMB}`);
    return result;
  }

  // collect(label) after delayMs, unless the process is shutting down first (the timer never keeps it alive).
  function collectLater(label, delayMs) {
    if (!enabled || done.has(label)) return null;
    const timer = setTimeout(() => {
      if (done.has(label)) return;
      let busy = false;
      try { busy = playerInSpace() === true; } catch (_error) { busy = false; }
      if (busy) { done.add(label); log.info(`[BootGc] ${label} skipped: player in space`); return; }
      collect(label);
    }, delayMs);
    timer.unref?.();
    return timer;
  }

  return { collect, collectLater, get enabled() { return enabled; } };
}

// The scene map is handed in by the server entry (bootstrap.js: setScenesSource) so this _secondary file imports no
// engine module (test/modApi.test.js: stock exceptions cannot grow). No source set = nobody is known to be in space.
let scenesSource = () => null;
function setScenesSource(source) {
  scenesSource = typeof source === "function" ? source : () => null;
}

// Is any player session inside a space scene right now?
function playerInSpaceNow() {
  const scenes = scenesSource();
  if (!(scenes instanceof Map)) return false;
  for (const scene of scenes.values()) if (scene && scene.sessions instanceof Map && scene.sessions.size > 0) return true;
  return false;
}

// b3 (14 Dec): has start-up settled? Armed by the server entry at the same moment as the boot-complete collection and
// true once that delay has run on the event loop (a stalled loop delays the timer, so the flag only turns after the
// stall). Not armed (unit tests, tools that never start the listener) = settled, so nothing waits for a timer that
// was never set. Corp market sales wait for this so a cold-boot freeze cannot time their daemon call out.
let settleArmed = false; // held or armed: start-up has begun and has not settled
let settleTimerSet = false;
let settled = false;
// Called by the server entry just before the listener starts: from then on start-up counts as not settled, so a sale
// that comes due while the listener and the LU start-up run (two ~27 s freezes seen there) is held too.
function holdStartupSettle() {
  settleArmed = true;
}
function armStartupSettle(delayMs, options = {}) {
  if (settleTimerSet) return null;
  settleArmed = true;
  settleTimerSet = true;
  const timer = setTimeout(() => { settled = true; }, delayMs);
  timer.unref?.();
  return timer;
}
function startupSettled() {
  return !settleArmed || settled;
}
function resetStartupSettleForTests() {
  settleArmed = false;
  settleTimerSet = false;
  settled = false;
}

let shared = null;
// The process's collector, made on first use with the server logger.
function forProcess() {
  if (!shared) shared = createBootGc({ log: require("../utils/logger"), playerInSpace: playerInSpaceNow });
  return shared;
}

module.exports = { createBootGc, forProcess, runtimeGc, playerInSpaceNow, setScenesSource, armStartupSettle, holdStartupSettle, startupSettled, resetStartupSettleForTests };
