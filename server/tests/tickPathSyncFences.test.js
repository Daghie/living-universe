"use strict";

// #430a: generated synthetic records only. Inject the held worker at waitDirect;
// the real store, repositories and mission store still select every wait/flag.
require("./helpers/testEnv")({ persistenceDirect: true, durableFenceQueue: true });
const test = require("node:test"), assert = require("node:assert/strict");
const { setTimeout: delay } = require("node:timers/promises");
const store = require("../src/gameStore");
const worker = require("../src/gameStore/persistenceWorker");
const logger = require("../src/utils/logger");
const { createTableRepository } = require("../src/gameStore/tableRepository");
const { handoffOrSync } = require("../src/gameStore/durableHandoff");
const { createMiningMissionStore } = require("../src/_secondary/miningMissions/miningMissionStore");
const { createRetirementRuntime } = require("../src/space/npc/ambientTraffic/livingRetirementRuntime");

const M = "miningMissionState", N = "npcRuntimeState", X = "xEveRuntime";
// Load-hardening (#457): the held worker used to really sleep (Atomics.wait) and the rows summed the measured
// sleeps against 300 ms. A preempted process overslept (300.7 / 338.9 ms seen under parallel lanes) although the
// product granted only 250 ms of credit. The held worker now advances a monotonic file-level clock by exactly the
// wait it was granted: the production budget (persistenceSyncBudget reads performance.now) still sees that time
// pass, refills from it and splits one deadline across callers, but host scheduling no longer adds to the sum.
// The clock is never rewound (the process-wide bucket keeps its charges across cases); real time keeps flowing
// underneath, so the 1050 ms refill delay between cases is unchanged.
const realNow = performance.now.bind(performance);
let heldSkewMs = 0;
performance.now = () => realNow() + heldSkewMs;
const sleep = ms => { if (ms > 0) heldSkewMs += ms; };
let serial = 0;
async function held(t, tables = [M], behaviour = null) {
  await delay(1050); // Refill the production process-wide bucket between cases.
  for (const table of tables) {
    store.ensureTable(table);
    assert.equal(store.flushTableSync(table).success, true, "warm clean synthetic table");
  }
  const waits = [], errors = [], warns = [];
  const original = worker.waitDirect;
  const mock = t.mock.method(worker, "waitDirect", (seq, timeoutMs = 5000) => {
    const start = performance.now(), index = waits.length;
    const result = behaviour ? behaviour({ seq, timeoutMs, index, original }) : (() => {
      sleep(timeoutMs);
      return { durable: false, timedOut: true, error: "injected held worker" };
    })();
    waits.push({ timeoutMs, elapsedMs: performance.now() - start });
    return result;
  });
  t.mock.method(logger, "printError", () => {});
  t.mock.method(logger, "writeServerLog", (level, message) => {
    if (level === "ERR") errors.push(String(message));
    if (level === "WRN") warns.push(String(message));
  });
  t.after(async () => {
    mock.mock.restore();
    // Let the real worker acknowledge the artificial wait, then clean its rows.
    await Promise.all(tables.map(table => store.waitForTableFlush(table)));
  });
  function write(table) {
    assert.equal(store.write(table, `/430a/${++serial}`, { serial }).success, true);
  }
  return { waits, errors, warns, write };
}
const sum = waits => waits.reduce((n, r) => n + r.elapsedMs, 0);

test("R1b: four mission fences under a held worker share a bounded wait and retain pending flags", async t => {
  const f = await held(t);
  const missions = createMiningMissionStore({ repo: createTableRepository("service:mining", { store }) });
  assert.equal(missions.saveMission({ missionID: "MM-held", phase: "assigned", flightID: "wing" }).success, true);
  const results = Array.from({ length: 4 }, () => missions.flush());
  t.diagnostic(JSON.stringify({ row: "R1b", calls: f.waits.length, waitedMs: sum(f.waits), results }));
  assert.ok(sum(f.waits) <= 300, `four mission fences waited ${sum(f.waits)} ms (dev ~20000)`);
  for (const result of results) {
    assert.equal(result.success, false);
    assert.equal(result.pending, true);
    assert.equal(result.busy, true);
    assert.equal(result.timedOut, true);
    assert.equal(result.errorMsg, "MISSION_FLUSH_PENDING");
  }
  assert.deepEqual(f.errors, [], "an opted-in timeout is pending, without ERR");
});

test("R1a: repository, tick and handoff continuation share one opted-in budget", async t => {
  const f = await held(t, [M, N, X]);
  const repo = createTableRepository("service:mining", { store });
  f.write(M); f.write(N); f.write(X);
  const results = [repo.flushTableSync(M, { syncWaitMs: 250 }),
    store.flushTableSync(N, { syncWaitMs: 250 }), handoffOrSync(repo, X, { syncWaitMs: 250 })];
  t.diagnostic(JSON.stringify({ row: "R1a", waits: f.waits, results }));
  assert.ok(sum(f.waits) <= 300, `mixed callers waited ${sum(f.waits)} ms`);
  assert.ok(f.waits.reduce((n, row) => n + row.timeoutMs, 0) <= 250, "held waits receive at most 250 ms of credit");
  assert.ok(f.waits.every(row => row.timeoutMs <= 250), "repository forwards the opt-in");
  assert.ok(results.every(result => result.success === false && result.pending === true));
  assert.deepEqual(f.errors, []);
});

test("R1a control: a non-opted sync-required custody fence retains the 5 s wait and error", async t => {
  const f = await held(t, [N]);
  f.write(N);
  let result;
  const options = [], retirement = createRetirementRuntime({
    persistState: () => true, log: { warn() {} },
    livingStateStore: { flushDurably(value) {
      options.push(value); result = store.flushTableSync(N, value); return result;
    } },
  });
  assert.equal(retirement.persistStateDurably(100), false);
  // b24: the port now names itself (caller label for the slow-wait WARN). The control still proves the
  // non-opted path: exactly the label, no syncWaitMs (no tick budget) and no queue (synchronous fence).
  assert.deepEqual(options, [{ caller: "lu.checkpoint" }], "the actual retirement port preserves the default fence");
  t.diagnostic(JSON.stringify({ row: "sync-required", waits: f.waits, result }));
  assert.equal(f.waits.length, 1);
  assert.equal(f.waits[0].timeoutMs, 5000);
  assert.ok(f.waits[0].elapsedMs >= 4990, "default still fences for five seconds");
  assert.equal(result.success, false);
  assert.equal(result.timedOut, true);
  assert.notEqual(result.pending, true);
  // Save-timeout fix: the 5 s wait running out is slow-but-queued, not failed: WRN, never ERR (return value unchanged, above).
  assert.deepEqual(f.errors, [], "a timed-out fence is not an ERR");
  assert.equal(f.warns.filter(line => line.includes("sync flush pending for") && line.includes("stays queued")).length, 1);
  assert.deepEqual(result, { success: false, errorMsg: "FLUSH_ERROR", flushed: false, busy: true, timedOut: true });
});

test("save-timeout: a default fence that times out arms the stuck-save watchdog for its own batch", async t => {
  const f = await held(t, [N]);
  f.write(N);
  const armed = [];
  t.mock.method(worker, "noteFenceGaveUp", (seq, caller) => { armed.push({ seq, caller }); return true; });
  const result = store.flushTableSync(N, { caller: "lu.checkpoint" });
  assert.equal(result.timedOut, true);
  assert.equal(armed.length, 1);
  assert.equal(armed[0].caller, "lu.checkpoint");
  assert.deepEqual(f.errors, []);
});

test("R1a: reconciling the old batch and submitting dirty rows share one call deadline", async t => {
  const f = await held(t, [M], ({ seq, timeoutMs, index, original }) => {
    // The first wait reconciles the old batch on the REAL worker. Its real ack time (longer on a loaded host) is
    // held off the clock, then the wait is charged exactly 60 ms, so the second wait sees a fixed 40 ms remainder.
    if (index === 0) {
      const realStart = realNow(), acked = original(seq);
      heldSkewMs -= realNow() - realStart; sleep(60); return acked;
    }
    sleep(timeoutMs);
    return { durable: false, timedOut: true, error: "held second batch" };
  });
  f.write(M);
  store.flushTableAsync(M, { queue: true });
  f.write(M);
  const result = store.flushTableSync(M, { syncWaitMs: 100 });
  t.diagnostic(JSON.stringify({ row: "one-deadline", waits: f.waits, result }));
  assert.equal(f.waits.length, 2);
  assert.ok(f.waits[1].timeoutMs <= 40, "second wait receives only the remainder");
  assert.equal(result.pending, true);
});

test("R4: a real non-busy worker error still returns FLUSH_ERROR and ERR", async t => {
  const f = await held(t, [M], () => ({ durable: false, error: "SQLITE_IOERR injected" }));
  f.write(M);
  const result = store.flushTableSync(M, { syncWaitMs: 250 });
  assert.equal(result.success, false);
  assert.equal(result.errorMsg, "FLUSH_ERROR");
  assert.notEqual(result.pending, true);
  assert.ok(f.errors.some(line => line.includes("sync flush FAILED") && line.includes("SQLITE_IOERR")));
});

test("R6: repeated pending fences on one unacked batch never wait again", async t => {
  const f = await held(t);
  f.write(M);
  assert.equal(store.flushTableSync(M, { syncWaitMs: 250 }).pending, true);
  const before = f.waits.length, cpu = process.threadCpuUsage();
  const second = store.flushTableSync(M, { syncWaitMs: 250 });
  const used = process.threadCpuUsage(cpu), mainCpuMs = (used.user + used.system) / 1000;
  assert.equal(second.pending, true);
  assert.equal(f.waits.length, before, "no second Atomics wait before the ack");
  t.diagnostic(`R6 second pending fence main CPU ${mainCpuMs.toFixed(3)} ms`);
  assert.ok(mainCpuMs < 1, "short-circuit uses under 1 ms of main-thread CPU");
});

test("R6: a successful opted-in fence never acknowledges a newer write", async t => {
  const f = await held(t, [M], ({ seq, index, original }) => index === 0
    ? original(seq) : { durable: false, timedOut: true, error: "new batch is held" });
  f.write(M);
  assert.equal(store.flushTableSync(M, { syncWaitMs: 250 }).success, true);
  f.write(M);
  const result = store.flushTableSync(M, { syncWaitMs: 250 });
  assert.equal(result.success, false);
  assert.equal(result.pending, true, "later mutation needs its own acknowledged batch");
  assert.equal(f.waits.length, 2);
});

test("R1 control: retirement sync-required checkpoints do not opt in", () => {
  const options = [], runtime = createRetirementRuntime({
    livingStateStore: { flushDurably: value => { options.push(value); return { success: true }; } },
    persistState: () => true,
  });
  assert.equal(runtime.persistStateDurably(100), true);
  // b24: caller label only; no syncWaitMs and no queue, so the checkpoint does not opt in.
  assert.deepEqual(options, [{ caller: "lu.checkpoint" }]);
});
