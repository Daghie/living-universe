"use strict";

// F-CU 'fold catch-up' (port 261126.2, W6 DESIGN sec 14.7, R33 conditions C1-C5): walCheckpoint.worker.js re-polls after 25 ms (instead of the 1 s interval) when a fold that
// STARTED at log >= threshold saw the log grow while it ran and left a tail, at most 40 rounds per episode (cap -> counter + a WARN at most once a minute), so that within a few
// rounds a fold ends with nothing left and the next commit restarts (and truncates) the WAL. Rollback EVEJS_WAL_FOLD_CATCHUP=0 = the plain 1 s poll.
// NOTE (W73, 2 Dec 2026): the rows below run with EVEJS_WAL_FOLD_PACE=0, i.e. the F1d/F-CU poll exactly; the default poll is now tail-paced
// (portWalFoldPace.test.js). The catch-up itself still runs in both modes (the pace path re-polls through the same bounded schedule).
// The worker file runs in a vm sandbox against a simulated WAL on a VIRTUAL clock (deterministic): a writer committing 100 frames every 50 ms (2k frames/s) into a log past the
// threshold, folds at 10 frames/ms; SQLite restarts the log when a commit begins while every frame is folded.
//   C-1 burst writer: the log restarts within <= 2 s after the first long fold with F-CU; WITHOUT it (env 0, i.e. 50d3a3dc2) there is no restart in 20 s  (RED on 50d3a3dc2)
//   C-2 a stopped writer: no extra polls (the only timer is the interval); an idle log at/under the threshold is not polled quickly either
//   C-3 EVEJS_WAL_FOLD_CATCHUP=0: today's behaviour, counters stay 0
//   C-4 close during a catch-up: the pending quick re-poll is cleared and never runs, the db closes once
//   C-5 cap: a writer that always lands frames during every fold -> at most 40 quick rounds per episode, the cap is counted and WARNs once a minute, the 1 s poll continues
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");

const SOURCE = fs.readFileSync(path.join(__dirname, "../src/gameStore/walCheckpoint.worker.js"), "utf8");
const THRESHOLD = 25000;

// A virtual machine for one worker: timers on a virtual clock, a fake WAL, a fake writer.
function simulate({ env = {}, writerEvery = 50, writerFrames = 100, writerStopsAt = Infinity, foldFramesPerMs = 10, startLog = 150000, startCheckpointed = 100000,
  alwaysTailDuringFold = false, readerHoldsLog = false } = {}) {
  const sim = { t: 0, log: startLog, cp: startCheckpointed, resets: 0, resetTimes: [], folds: [], polls: 0, warns: [], timers: [], seq: 0, closedDb: 0, portClosed: 0,
    messages: [], nextCommitAt: writerEvery };
  const commit = at => {
    if (at >= writerStopsAt) return;
    if (sim.cp >= sim.log && !readerHoldsLog) { sim.log = 0; sim.cp = 0; sim.resets += 1; sim.resetTimes.push(at); }
    sim.log += writerFrames;
  };
  // writer commits up to (and including) time `until`
  const writeUntil = until => { while (sim.nextCommitAt <= until) { commit(sim.nextCommitAt); sim.nextCommitAt += writerEvery; } };
  const landDuringFold = at => { if (at < writerStopsAt) sim.log += writerFrames; };
  const db = {
    pragma(text, options) {
      if (text === "journal_mode") return "wal";
      if (text === "wal_checkpoint(NOOP)") { writeUntil(sim.t); return [{ busy: 0, log: sim.log, checkpointed: sim.cp }]; }
      if (text === "wal_checkpoint(PASSIVE)") {
        writeUntil(sim.t);
        const startLogLen = sim.log, frames = sim.log - sim.cp, foldMs = frames / foldFramesPerMs, startedAt = sim.t;
        sim.t += foldMs;
        // the writer keeps committing while the fold runs (commits during a fold cannot restart the log: the fold holds the frames)
        const before = sim.cp;
        sim.cp = startLogLen;
        while (sim.nextCommitAt <= sim.t) { landDuringFold(sim.nextCommitAt); sim.nextCommitAt += writerEvery; if (alwaysTailDuringFold) break; }
        if (alwaysTailDuringFold && sim.log === startLogLen) sim.log += writerFrames;
        sim.folds.push({ at: startedAt, ms: foldMs, startLog: startLogLen, tail: sim.log - sim.cp, copied: startLogLen - before });
        return [{ busy: 0, log: sim.log, checkpointed: sim.cp }];
      }
      return [];
    },
    close() { sim.closedDb += 1; },
  };
  const timers = sim.timers;
  const add = (fn, ms, repeat) => { const timer = { id: ++sim.seq, at: sim.t + ms, fn, repeat: repeat ? ms : 0, cleared: false }; timers.push(timer); return timer; };
  let handleMessage;
  const sandbox = {
    require(name) {
      if (name === "node:worker_threads") return { parentPort: { postMessage: m => sim.messages.push(m), on: (_n, fn) => { handleMessage = fn; }, close() { sim.portClosed += 1; } },
        workerData: { database: "/nonexistent/sim.sqlite", thresholdPages: THRESHOLD, intervalMs: 1000, maxIntervalMs: 90000, readyFlag: null }, threadId: 1 };
      if (name === "node:perf_hooks") return { performance: { now: () => sim.t } };
      if (name === "node:fs") return { mkdirSync() {} };
      if (name === "node:path") return path;
      if (name === "better-sqlite3") return function Database() { return db; };
      if (name === "./writeDiagnostics") return { appendRecord() {} };
      throw Error(`unexpected dependency ${name}`);
    },
    process: { env: { EVEJS_SQLITE_WRITE_DIAGNOSTICS: "0", EVEJS_SQLITE_CHECKPOINT_COUNTERS_MS: "1000", EVEJS_WAL_FOLD_PACE: "0", ...env }, pid: 1 },
    setInterval: (fn, ms) => add(fn, ms, true),
    setTimeout: (fn, ms) => add(fn, ms, false),
    clearInterval: timer => { if (timer) timer.cleared = true; },
    clearTimeout: timer => { if (timer) timer.cleared = true; },
    console: { warn: line => sim.warns.push({ at: sim.t, line }), log() {} },
    Number, Math, Date, Atomics, Infinity,
  };
  vm.runInNewContext(SOURCE, sandbox, { filename: "walCheckpoint.worker.js" });
  // run the virtual clock to `until`: the earliest live timer first
  sim.run = until => {
    for (;;) {
      const live = timers.filter(t => !t.cleared && t.at <= until).sort((a, b) => a.at - b.at || a.id - b.id);
      if (live.length === 0) break;
      const timer = live[0];
      if (timer.at > sim.t) sim.t = timer.at;
      if (!timer.repeat) timer.cleared = true;
      timer.fn();
      if (timer.repeat && !timer.cleared) timer.at = sim.t + timer.repeat;   // setInterval: the next run counts from the END of a long callback
    }
    if (until > sim.t) sim.t = until;
    writeUntil(sim.t);
  };
  sim.counters = () => { const last = [...sim.messages].reverse().find(m => m.counters); return last ? last.counters : null; };
  sim.close = () => handleMessage({ close: true });
  sim.pendingQuickTimers = () => timers.filter(t => !t.cleared && !t.repeat).length;
  return sim;
}

test("C-1 a burst writer: with F-CU the WAL restarts within <= 2 s after the first long fold; without it (50d3a3dc2) it does not restart in 20 s", () => {
  const withIt = simulate();
  withIt.run(20000);
  assert.ok(withIt.folds.length >= 3, "the first fold plus the catch-up folds ran");
  const firstFoldEnd = withIt.folds[0].at + withIt.folds[0].ms;
  assert.ok(withIt.resets >= 1, "the WAL restarted at least once");
  assert.ok(withIt.resetTimes[0] - firstFoldEnd <= 2000, `restart ${Math.round(withIt.resetTimes[0] - firstFoldEnd)} ms after the first long fold (${Math.round(withIt.folds[0].ms)} ms fold)`);
  const counters = withIt.counters();
  assert.ok(counters.catchupRounds >= 1 && counters.catchupResets >= 1, JSON.stringify(counters));
  assert.equal(counters.cleanFoldNoReset, 0, "every clean fold was followed by a restart: no reader held the log");
  const off = simulate({ env: { EVEJS_WAL_FOLD_CATCHUP: "0" } });
  off.run(20000);
  assert.equal(off.resets, 0, "the plain 1 s poll never sees a fold end with nothing left under this writer (what 50d3a3dc2 does)");
  assert.ok(off.log > 0 && off.log > THRESHOLD, "and the log stays past the threshold");
});

test("C-2 a stopped writer: no extra polls - the only timer is the interval, an episode ends when nothing is left", () => {
  const stopped = simulate({ writerStopsAt: 0 });
  stopped.run(30000);
  assert.equal(stopped.pendingQuickTimers(), 0, "no quick re-poll left pending");
  assert.equal(stopped.counters().catchupRounds, 0, "no catch-up round at all: nothing grew during the fold");
  assert.equal(stopped.folds.length, 1, "one fold, then idle (log == checkpointed)");
  // a burst that stops: the quick rounds stop by themselves
  const burst = simulate({ writerStopsAt: 6000 });
  burst.run(30000);
  assert.equal(burst.pendingQuickTimers(), 0);
  const rounds = burst.counters().catchupRounds;
  assert.ok(rounds >= 1 && rounds <= 40, `rounds ${rounds}`);
  assert.equal(burst.counters().catchupCapHits, 0);
  // below the threshold at fold start: no catch-up
  const small = simulate({ startLog: 10000, startCheckpointed: 2000 });
  small.run(5000);
  assert.equal(small.counters() === null || small.counters().catchupRounds === 0, true, "a log under the threshold never starts an episode");
});

test("C-3 EVEJS_WAL_FOLD_CATCHUP=0 is today's behaviour: no quick polls, counters stay 0", () => {
  const off = simulate({ env: { EVEJS_WAL_FOLD_CATCHUP: "0" } });
  off.run(20000);
  const counters = off.counters();
  assert.deepEqual([counters.catchupRounds, counters.catchupResets, counters.catchupCapHits], [0, 0, 0]);
  assert.equal(counters.cleanFoldNoReset, 0);
  assert.equal(off.pendingQuickTimers(), 0);
  // no quick polls: every fold starts >= ~1 s after the previous one ENDED (the 1 s interval counts from the end of the long callback)
  for (let i = 1; i < off.folds.length; i += 1) assert.ok(off.folds[i].at - (off.folds[i - 1].at + off.folds[i - 1].ms) >= 990, `fold ${i}: ${JSON.stringify(off.folds.map(f => [Math.round(f.at), Math.round(f.ms)]))}`);
  assert.ok(off.folds.length >= 3);
});

test("C-4 a close during a catch-up clears the pending quick re-poll: it never runs, the db closes once", () => {
  const sim = simulate();
  sim.run(5200);                                       // inside the first fold's aftermath: a quick re-poll is pending
  assert.ok(sim.pendingQuickTimers() >= 1 || sim.counters().catchupRounds >= 1, "a catch-up is under way");
  const foldsBefore = sim.folds.length;
  sim.close();
  assert.equal(sim.pendingQuickTimers(), 0, "the quick re-poll timer is gone");
  sim.run(20000);
  assert.equal(sim.folds.length, foldsBefore, "no fold after the close");
  assert.deepEqual([sim.closedDb, sim.portClosed], [1, 1]);
});

test("C-5 cap: a writer that lands frames during every fold -> at most 40 quick rounds per episode, the cap is counted, the WARN is rate-limited, the 1 s poll goes on", () => {
  const sim = simulate({ alwaysTailDuringFold: true, writerEvery: 5, writerFrames: 400, foldFramesPerMs: 400 });
  sim.run(5000);
  const rounds = sim.counters().catchupRounds;
  const firstHits = sim.counters().catchupCapHits;
  assert.ok(firstHits >= 1, JSON.stringify(sim.counters()));
  assert.ok(rounds <= 40 * (firstHits + 1), `5 s of virtual time span ${firstHits + 1} episode(s): ${rounds} quick rounds, never more than 40 per episode`);
  sim.run(130000);
  const hits = sim.counters().catchupCapHits;
  assert.ok(hits >= 2, `later episodes hit the cap again (${hits})`);
  assert.ok(sim.warns.length >= 1 && sim.warns.length <= Math.ceil(130000 / 60000) + 1, `warns ${sim.warns.length} for ${hits} cap hits`);
  assert.match(sim.warns[0].line, /40-round cap/);
  assert.ok(sim.warns.length < hits, "the WARN is rate-limited (fewer lines than cap hits)");
  // no episode ever ran more than 40 quick rounds back to back
  const perEpisodeMax = sim.counters().catchupRounds / Math.max(1, hits);
  assert.ok(perEpisodeMax <= 41, `rounds per episode ${perEpisodeMax}`);
});

test("C-6 cleanFoldNoReset: a fold that ends with every frame folded while a reader holds the old snapshot (the next commit does not restart the log) is counted; a normal restart is not", () => {
  const held = simulate({ readerHoldsLog: true });
  held.run(20000);
  assert.ok(held.counters().cleanFoldNoReset >= 1, JSON.stringify(held.counters()));
  assert.equal(held.resets, 0, "the log never restarted (the reader held it)");
  const normal = simulate();
  normal.run(20000);
  assert.equal(normal.counters().cleanFoldNoReset, 0);
  assert.ok(normal.counters().catchupResets >= 1);
});
