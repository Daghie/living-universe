"use strict";

// W73 'WAL fold pacing' (design DESIGN-wal-checkpoint-pacing-W73 option A, 2 Dec 2026): the background checkpointer folds the unfolded TAIL,
// not the whole log. The owner's rehearsal measured 1,519 folds in 63 min (0.44 s fixed + ~0.055 ms/frame, longest 7.2 s), each starting on the
// backlog the 1 s poll and the previous fold left; slow mining/npc writes overlapped those windows. Rows (RED on ae80606c9, which folds any tail
// once the TOTAL log passes the threshold):
//  P1 decision lines (pin): the pace path's tail trigger + quiet gate + max interval, the rollback branch, and the pace quick re-poll
//  P2 real WAL: a >= TAIL_PAGES tail is folded while the log is far BELOW the 25k threshold; with EVEJS_WAL_FOLD_PACE=0 it is left unfolded
//  P3 vm sim: with the log past the threshold, a small tail that keeps changing is not folded; once the writer stops it is folded to zero
//  P4 wiring: the default poll is 250 ms and the worker gets tailPages/quietMs; the rollback gets the 1,000 ms poll; an explicit interval wins
//  P5 diag: a fold's checkpoint record carries framesDelta (frames copied by THIS fold) and tailBefore; counters carry maximumFramesPerFold
//  P6 vm sim: a below-threshold fold that leaves a tail is followed by the next fold after ~25 ms, not after the 250 ms interval
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { EventEmitter } = require("node:events");
const { setTimeout: delay } = require("node:timers/promises");
const vm = require("node:vm");
const Database = require("better-sqlite3");
const wal = require("../src/gameStore/walCheckpoint");

async function until(check, ms, step = 20) {
  const end = Date.now() + ms;
  while (Date.now() < end) { const value = check(); if (value) return value; await delay(step); }
  return check();
}

function withEnv(values, run) {
  const saved = {};
  for (const [name, value] of Object.entries(values)) {
    saved[name] = process.env[name];
    if (value === undefined) delete process.env[name]; else process.env[name] = value;
  }
  try { return run(); } finally {
    for (const [name, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[name]; else process.env[name] = value;
    }
  }
}

// The worker file (the real source) in a vm sandbox: a virtual clock, a fake WAL and a fake writer (the F-CU harness shape).
// workerData carries the W73 fields a real createWalCheckpointer passes.
function simulate({ env = {}, writerEvery = 50, writerFrames = 10, writerStopsAt = Infinity, foldFramesPerMs = 10,
  startLog = 30_000, startCheckpointed = 29_600 } = {}) {
  const SOURCE = fs.readFileSync(path.join(__dirname, "../src/gameStore/walCheckpoint.worker.js"), "utf8");
  const sim = { t: 0, log: startLog, cp: startCheckpointed, folds: [], timers: [], seq: 0, closedDb: 0, messages: [] };
  const commit = at => {
    if (at >= writerStopsAt) return;
    if (sim.cp >= sim.log) { sim.log = 0; sim.cp = 0; }
    sim.log += writerFrames;
  };
  const writeUntil = at => { while (sim.nextCommitAt <= at) { commit(sim.nextCommitAt); sim.nextCommitAt += writerEvery; } };
  sim.nextCommitAt = writerEvery;
  const db = {
    pragma(text) {
      if (text === "journal_mode") return "wal";
      if (text === "wal_checkpoint(NOOP)") { writeUntil(sim.t); return [{ busy: 0, log: sim.log, checkpointed: sim.cp }]; }
      if (text === "wal_checkpoint(PASSIVE)") {
        writeUntil(sim.t);
        const startLog = sim.log, frames = sim.log - sim.cp, foldMs = frames / foldFramesPerMs, startedAt = sim.t;
        sim.t += foldMs;
        sim.cp = startLog;
        writeUntil(sim.t);
        sim.folds.push({ at: startedAt, ms: foldMs, copied: frames, tailAfter: sim.log - sim.cp });
        return [{ busy: 0, log: sim.log, checkpointed: sim.cp }];
      }
      return [];
    },
    close() { sim.closedDb += 1; },
  };
  let handleMessage;
  const sandbox = {
    require(name) {
      if (name === "node:worker_threads") return { parentPort: { postMessage: m => sim.messages.push(m), on: (_n, fn) => { handleMessage = fn; }, close() {} },
        workerData: { database: "/nonexistent/sim.sqlite", thresholdPages: 25_000, intervalMs: 250, maxIntervalMs: 90_000,
          tailPages: 1_500, quietMs: 200, readyFlag: null }, threadId: 1 };
      if (name === "node:perf_hooks") return { performance: { now: () => sim.t } };
      if (name === "node:fs") return { mkdirSync() {} };
      if (name === "node:path") return path;
      if (name === "better-sqlite3") return function Database() { return db; };
      if (name === "./writeDiagnostics") return { appendRecord() {} };
      throw Error(`unexpected dependency ${name}`);
    },
    process: { env: { EVEJS_SQLITE_WRITE_DIAGNOSTICS: "0", EVEJS_SQLITE_CHECKPOINT_COUNTERS_MS: "0", ...env }, pid: 1 },
    setInterval: (fn, ms) => { const timer = { id: ++sim.seq, at: sim.t + ms, fn, repeat: ms, cleared: false }; sim.timers.push(timer); return timer; },
    setTimeout: (fn, ms) => { const timer = { id: ++sim.seq, at: sim.t + ms, fn, repeat: 0, cleared: false }; sim.timers.push(timer); return timer; },
    clearInterval: timer => { if (timer) timer.cleared = true; },
    clearTimeout: timer => { if (timer) timer.cleared = true; },
    console: { warn() {}, log() {} },
    Number, Math, Date, Infinity,
  };
  vm.runInNewContext(SOURCE, sandbox, { filename: "walCheckpoint.worker.js" });
  sim.run = untilAt => {
    for (;;) {
      const live = sim.timers.filter(t => !t.cleared && t.at <= untilAt).sort((a, b) => a.at - b.at || a.id - b.id);
      if (!live.length) break;
      const timer = live[0];
      if (timer.at > sim.t) sim.t = timer.at;
      if (!timer.repeat) timer.cleared = true;
      timer.fn();
      if (timer.repeat && !timer.cleared) timer.at = sim.t + timer.repeat;
    }
    if (untilAt > sim.t) sim.t = untilAt;
    writeUntil(sim.t);
  };
  sim.close = () => handleMessage({ close: true });
  return sim;
}

test("P1: the poll decisions (pin): W73's tail trigger + quiet gate by default, F1d's total-log rule on the EVEJS_WAL_FOLD_PACE=0 rollback", () => {
  const src = fs.readFileSync(path.join(__dirname, "../src/gameStore/walCheckpoint.worker.js"), "utf8").replace(/\r\n/g, "\n");
  assert.match(src, /const FOLD_PACE = process\.env\.EVEJS_WAL_FOLD_PACE !== "0";/, "the rollback flag is read");
  assert.match(src, /const quiet = now - tailSteadyAt >= FOLD_QUIET_MS;/, "the quiet gate: the unfolded tail stopped changing");
  assert.match(src, /if \(tailFrames < TAIL_PAGES && !\(Number\(pending\.log\) >= workerData\.thresholdPages && quiet\) && sinceFold < workerData\.maxIntervalMs\) return;/,
    "pace: fold at the tail trigger, at a quiet tail while the log is past the threshold, or after the max interval");
  assert.match(src, /\} else if \(pending\.log < workerData\.thresholdPages && sinceFold < workerData\.maxIntervalMs\) return;/,
    "rollback: the F1d total-log rule");
  assert.match(src, /if \(CATCHUP_ENABLED && !result\.busy && Number\(result\.log\) > Number\(result\.checkpointed\) &&\n\s+\(FOLD_PACE \|\|/,
    "pace re-polls after a fold that leaves a tail, regardless of the log threshold");
});

test("P2: a >= TAIL_PAGES tail is folded while the log is BELOW the 25k threshold; EVEJS_WAL_FOLD_PACE=0 leaves it unfolded", { timeout: 60000 }, async t => {
  const root = fs.mkdtempSync(path.join(process.env.TMPDIR || os.tmpdir(), "evejs-walpace-"));
  const file = path.join(root, "w.sqlite");
  const db = new Database(file);
  db.pragma("page_size = 512");
  db.pragma("journal_mode = WAL");
  db.pragma("synchronous = NORMAL");
  db.pragma("wal_autocheckpoint = 0");
  db.exec("CREATE TABLE d (id INTEGER PRIMARY KEY, v BLOB)");
  t.after(() => { try { db.close(); } catch (_) {} fs.rmSync(root, { recursive: true, force: true }); });
  const insert = db.prepare("INSERT INTO d(v) VALUES (?)");
  for (let i = 0; i < 22; i += 1) insert.run(Buffer.alloc(40_000, 3)); // ~1.7k frames, a log far below THRESHOLD_PAGES
  const state = () => db.pragma("wal_checkpoint(NOOP)")[0];
  const before = state();
  assert.ok(Number(before.log) >= 1500, `the tail is ${before.log} frames (>= TAIL_PAGES)`);
  assert.ok(Number(before.log) < wal.THRESHOLD_PAGES, `and the log is below the ${wal.THRESHOLD_PAGES}-frame threshold: ${before.log}`);
  assert.equal(Number(before.checkpointed), 0, "nothing folded yet");
  // Rollback: the F1d total-log rule waits for the log, so a tail below the threshold stays unfolded.
  const saved = process.env.EVEJS_WAL_FOLD_PACE;
  process.env.EVEJS_WAL_FOLD_PACE = "0";
  let rollback;
  try {
    rollback = wal.createWalCheckpointer(db, file, { enabled: true, intervalMs: 50, maxIntervalMs: 3_600_000, warn: () => {} });
    assert.ok(await until(() => rollback.getStatus().mode === "worker", 20000), "the rollback worker is adopted");
    await delay(1200);
    assert.equal(Number(state().checkpointed), 0, "the rollback left the below-threshold tail unfolded (today's rule)");
  } finally {
    await rollback?.close();
    if (saved === undefined) delete process.env.EVEJS_WAL_FOLD_PACE; else process.env.EVEJS_WAL_FOLD_PACE = saved;
  }
  // Pace (default): the same tail is folded by the tail trigger alone.
  const pace = wal.createWalCheckpointer(db, file, { enabled: true, intervalMs: 50, maxIntervalMs: 3_600_000, warn: () => {} });
  t.after(() => pace.close());
  assert.ok(await until(() => pace.getStatus().mode === "worker", 20000), "the pace worker is adopted");
  assert.ok(await until(() => Number(state().checkpointed) >= Number(state().log), 10000, 10),
    `the >= TAIL_PAGES tail below the threshold was folded: ${JSON.stringify(state())}`);
  const last = pace.getStatus().lastCheckpoint;
  assert.ok(last && Number(last.tailBefore) >= 1500, `the fold started on the tail: ${JSON.stringify(last)}`);
});

test("P3: past the threshold, a small tail that keeps changing is not folded; it is folded to zero once the writer stops", () => {
  const pace = simulate({ writerStopsAt: 2000 });
  pace.run(2000); // the writer commits every 50 ms until t=2000 (tail ~790 frames, always changing, log past 25k)
  assert.equal(pace.folds.length, 0, "no fold while the writer keeps the tail moving (the rollback folds at its first poll)");
  pace.run(4000);
  assert.equal(pace.folds.length, 1, "one fold after the writer stopped");
  assert.equal(pace.cp, pace.log, "the quiet tail was folded to zero (F1d: the next write restarts the log)");
  assert.ok(pace.folds[0].copied < 1_500, `the fold copied the small tail only: ${pace.folds[0].copied}`);
  // the same harness on the rollback path: the first poll folds while the writer is still active
  const rollback = simulate({ env: { EVEJS_WAL_FOLD_PACE: "0" } });
  rollback.run(2000);
  assert.ok(rollback.folds.length >= 1, "the rollback's first poll folds (today's behaviour, RED on the old rule)");
});

test("P6: a below-threshold fold that leaves a tail is followed by the next fold after ~25 ms, not after the interval", () => {
  // startLog 5,000 frames (far below the 25k threshold), a writer at 3 frames/ms: the first fold copies ~5,750 frames in ~575 ms,
  // the writer lands ~1,725 frames while it runs, so a tail >= TAIL_PAGES remains and the quick re-poll starts the next fold at once.
  const sim = simulate({ startLog: 5_000, startCheckpointed: 0, writerEvery: 10, writerFrames: 30, writerStopsAt: 1_000, foldFramesPerMs: 10 });
  sim.run(2000);
  assert.ok(sim.folds.length >= 2, `two folds below the threshold: ${JSON.stringify(sim.folds.map(f => [Math.round(f.at), Math.round(f.ms)]))}`);
  const gap = sim.folds[1].at - (sim.folds[0].at + sim.folds[0].ms);
  assert.ok(gap >= 0 && gap <= 50, `the second fold started ${Math.round(gap)} ms after the first ended (quick re-poll, not the 250 ms interval)`);
  const rollback = simulate({ env: { EVEJS_WAL_FOLD_PACE: "0" }, startLog: 5_000, startCheckpointed: 0,
    writerEvery: 10, writerFrames: 30, writerStopsAt: 1_000, foldFramesPerMs: 10 });
  rollback.run(2000);
  assert.equal(rollback.folds.length, 0, "the rollback never folds a log below the threshold (today's rule)");
});

test("P4: the default poll/wiring is 250 ms with tailPages/quietMs; EVEJS_WAL_FOLD_PACE=0 restores the 1,000 ms poll", () => {
  const capture = (env, options = {}) => withEnv({ EVEJS_WAL_FOLD_PACE: env.pace, EVEJS_WAL_TAIL_PAGES: env.tailPages }, () => {
    let data;
    const fake = Object.assign(new EventEmitter(), { unref() {}, postMessage() {}, terminate: async () => {} });
    const checkpointer = wal.createWalCheckpointer({ open: true, pragma() {} }, "unused", { enabled: true, ...options,
      createWorker: (_file, settings) => { data = settings.workerData; return fake; }, warn: () => {} });
    checkpointer.close();
    return data;
  });
  const pace = capture({});
  assert.equal(pace.intervalMs, 250, "the pace poll is 250 ms");
  assert.equal(pace.tailPages, wal.TAIL_PAGES, "the tail trigger");
  assert.equal(wal.TAIL_PAGES, 1_500, "option A's start value");
  assert.equal(pace.quietMs, wal.FOLD_QUIET_MS, "the quiet gate");
  assert.equal(wal.FOLD_QUIET_MS, 200);
  const rollback = capture({ pace: "0" });
  assert.equal(rollback.intervalMs, 1000, "the rollback keeps the 1,000 ms poll");
  assert.equal(capture({}, { intervalMs: 20 }).intervalMs, 20, "an explicit interval still wins");
  // EVEJS_WAL_TAIL_PAGES sizes the knob (design Q3: TAIL_PAGES pending the bench; option B = the same mechanism, larger tail)
  assert.equal(capture({ tailPages: "8000" }).tailPages, 8000, "the tail trigger is tunable without a rebuild");
});

test("P5: a fold's checkpoint record carries framesDelta and tailBefore; the counters carry maximumFramesPerFold", { timeout: 60000 }, async t => {
  const root = fs.mkdtempSync(path.join(process.env.TMPDIR || os.tmpdir(), "evejs-walpace-diag-"));
  const file = path.join(root, "w.sqlite");
  const db = new Database(file);
  db.pragma("page_size = 512");
  db.pragma("journal_mode = WAL");
  db.pragma("synchronous = NORMAL");
  db.pragma("wal_autocheckpoint = 0");
  db.exec("CREATE TABLE d (id INTEGER PRIMARY KEY, v BLOB)");
  t.after(() => { try { db.close(); } catch (_) {} fs.rmSync(root, { recursive: true, force: true }); });
  const insert = db.prepare("INSERT INTO d(v) VALUES (?)");
  for (let i = 0; i < 20; i += 1) insert.run(Buffer.alloc(40_000, 7));
  const burst = db.pragma("wal_checkpoint(NOOP)")[0]; // no writer runs from here on: the fold's tail is fixed
  const checkpointer = wal.createWalCheckpointer(db, file, { enabled: true, intervalMs: 20, thresholdPages: 1, maxIntervalMs: 3_600_000, warn: () => {} });
  t.after(() => checkpointer.close());
  assert.ok(await until(() => checkpointer.getStatus().mode === "worker", 20000), "the worker is adopted");
  assert.ok(await until(() => {
    const last = checkpointer.getStatus().lastCheckpoint;
    const state = db.pragma("wal_checkpoint(NOOP)")[0];
    return last && Number(state.checkpointed) >= Number(state.log);
  }, 10000), "a fold ran and the WAL is fully folded");
  const last = checkpointer.getStatus().lastCheckpoint;
  assert.ok(Number.isInteger(Number(last.framesDelta)) && Number(last.framesDelta) >= 1, `framesDelta: ${JSON.stringify(last)}`);
  assert.ok(Number.isInteger(Number(last.tailBefore)) && Number(last.tailBefore) === Number(last.framesDelta),
    `tailBefore is the tail this fold copied (no writer): ${JSON.stringify(last)}`);
  assert.equal(Number(last.framesDelta), Number(burst.log) - Number(burst.checkpointed), "framesDelta = the frames the fold copied");
  const counters = checkpointer.getStatus().counters;
  assert.ok(Number(counters.maximumFramesPerFold) >= Number(last.framesDelta),
    `maximumFramesPerFold >= this fold: ${JSON.stringify(counters)}`);
  assert.ok(Number(counters.framesCopied) >= Number(last.framesDelta), "framesCopied is cumulative");
});
