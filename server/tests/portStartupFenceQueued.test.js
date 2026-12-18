"use strict";

// Port 261126.2, W5 BT-2' (DESIGN-port-classB-boot-20261129 section 8): the LU start-up fences ('startup': population, returns-fence,
// persist) hand the batch to the persistence worker (queued checkpoint) and answer pending; a retry does nothing until the journal
// epoch passed the staged rows and never re-marks the full rewrite; livingBootStart polls such a wait without counting failed attempts
// and without blocking. OWNER NOTE: boot is NOT faster; the game thread just stops blocking.

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const SRC = path.join(__dirname, "../src");

// ---- BT-2': start-up fences ------------------------------------------------------------------------------------------------
const { createRetirementRuntime } = require(path.join(SRC, "space/npc/ambientTraffic/livingRetirementRuntime"));

function fenceHarness({ journal = true, ackAfter = Infinity } = {}) {
  const calls = { markFullRewrite: 0, persistState: 0, queued: 0, sync: 0, warn: [] };
  let epoch = 10;
  let acked = false;
  const store = {
    flushDurably(options = {}) {
      if (options.queue === true) {
        if (acked) { calls.queued += 1; return { success: true }; }
        calls.queued += 1;
        return { success: false, pending: true, errorMsg: "DURABLE_FLUSH_PENDING", epoch, completion: Promise.resolve() };
      }
      calls.sync += 1;
      return { success: true };
    },
  };
  if (journal) store.journalEpoch = () => epoch;
  const runtime = createRetirementRuntime({
    getState: () => ({}), setState() {}, markRetirementDirty() {}, markRetirementRemoved() {}, markFlightDirty() {},
    markFullRewrite: () => { calls.markFullRewrite += 1; }, markMetaDirty() {},
    persistState: () => { calls.persistState += 1; return true; }, livingStateStore: store,
    log: { warn: line => calls.warn.push(line), info() {} },
  });
  return { runtime, calls, ack: () => { epoch += 1; acked = true; } };
}

test("BT-2a a start-up fence hands the batch to the worker and waits for the acknowledgement: no synchronous fence, one full rewrite, no re-staging on a retry", () => {
  const { runtime, calls, ack } = fenceHarness();
  assert.equal(typeof runtime.persistStartupDurably, "function", "the start-up fence exists");
  assert.equal(runtime.persistStartupDurably(1000, { label: "startup", fullRewrite: true }), false);
  assert.deepEqual({ rewrite: calls.markFullRewrite, staged: calls.persistState, queued: calls.queued, sync: calls.sync }, { rewrite: 1, staged: 1, queued: 1, sync: 0 });
  assert.equal(runtime.startupFenceWaiting(), true);
  for (let retry = 0; retry < 5; retry += 1) assert.equal(runtime.persistStartupDurably(1000 + retry, { label: "startup", fullRewrite: true }), false);
  assert.deepEqual({ rewrite: calls.markFullRewrite, staged: calls.persistState, queued: calls.queued, sync: calls.sync }, { rewrite: 1, staged: 1, queued: 1, sync: 0 },
    "five retries before the acknowledgement do nothing: no rewrite, no staging, no flush, no synchronous fence");
  ack();
  assert.equal(runtime.persistStartupDurably(2000, { label: "startup", fullRewrite: true }), true, "durable once the worker acknowledged");
  assert.equal(calls.markFullRewrite, 1, "the acknowledged retry does not rewrite the population again");
  // S-1 (r91): the fence after the acknowledgement is a QUEUED re-stage; with nothing owed (this harness answers success once acknowledged)
  // it answers durable and NO synchronous fence runs (owed rows and the bound: portStartupFenceRestage.test.js).
  assert.deepEqual({ sync: calls.sync, queued: calls.queued }, { sync: 0, queued: 2 }, "the first stage + one queued re-stage that finds nothing owed");
  assert.equal(runtime.startupFenceWaiting(), false);
});

test("BT-2b a kill during the wait is not durable: the acknowledgement never came, so the start-up never claims it; a restart replays it from the start", () => {
  const first = fenceHarness();
  assert.equal(first.runtime.persistStartupDurably(1, { label: "startup", fullRewrite: true }), false);
  for (let i = 0; i < 10; i += 1) assert.equal(first.runtime.persistStartupDurably(2 + i, { label: "startup" }), false);
  const restarted = fenceHarness();     // a new process: no memory of the wait
  assert.equal(restarted.runtime.persistStartupDurably(1, { label: "startup", fullRewrite: true }), false);
  assert.equal(restarted.calls.markFullRewrite, 1, "the restart stages the whole population again");
  assert.equal(restarted.calls.queued, 1);
});

test("BT-2c rollback and fallbacks: EVEJS_LU_STARTUP_FENCE_QUEUE=0 and a store without the journal epoch keep the synchronous fence", () => {
  const previous = process.env.EVEJS_LU_STARTUP_FENCE_QUEUE;
  try {
    const noJournal = fenceHarness({ journal: false });
    assert.equal(noJournal.runtime.persistStartupDurably(1, { label: "startup", fullRewrite: true }), true);
    assert.deepEqual({ rewrite: noJournal.calls.markFullRewrite, queued: noJournal.calls.queued, sync: noJournal.calls.sync }, { rewrite: 1, queued: 0, sync: 1 });
    process.env.EVEJS_LU_STARTUP_FENCE_QUEUE = "0";
    const off = fenceHarness();
    assert.equal(off.runtime.persistStartupDurably(1, { label: "startup", fullRewrite: true }), true);
    assert.deepEqual({ rewrite: off.calls.markFullRewrite, queued: off.calls.queued, sync: off.calls.sync }, { rewrite: 1, queued: 0, sync: 1 });
  } finally {
    if (previous === undefined) delete process.env.EVEJS_LU_STARTUP_FENCE_QUEUE; else process.env.EVEJS_LU_STARTUP_FENCE_QUEUE = previous;
  }
});

test("BT-2d the three 'startup' fences of completeStartup are the queued start-up fence, none is the synchronous one, and the population mark is inside it", () => {
  const text = fs.readFileSync(path.join(SRC, "space/npc/ambientTraffic/livingUniverseRuntime.js"), "utf8");
  assert.equal((text.match(/persistStartupDurably\(nowMs, \{ label: "startup"/g) || []).length, 3);
  assert.doesNotMatch(text, /persistStateDurably\(nowMs, "startup"\)/, "no synchronous 'startup' fence is left");
  assert.match(text, /persistStartupDurably\(nowMs, \{ label: "startup", fullRewrite: true \}\)\) throw startupFencePending\("LIVING_UNIVERSE_STARTUP_POPULATION_PENDING"\)/);
  const stage = /if \(startup\.stage === "population"\) \{[\s\S]*?startup\.stage = "returns";/.exec(text)[0];
  assert.doesNotMatch(stage, /^\s*markFullRewrite\(\);/m, "the population stage no longer re-marks the full rewrite on every attempt");
});

// livingBootStart: a wait for the worker is polled, not counted as a failure
const { createLivingBootStart } = require(path.join(SRC, "space/npc/ambientTraffic/livingBootStart"));
function bootHarness(steps) {
  const calls = { slices: 0, waits: [], info: [], warn: [] };
  let clock = 0;
  const bootStart = createLivingBootStart({
    skipReason: () => null,
    getRuntime: () => ({ startUpSlice() { const step = steps[Math.min(calls.slices, steps.length - 1)]; calls.slices += 1; clock += 10; if (step instanceof Error) throw step; return step; } }),
    notReadyCode: "LIVING_MODULE_NOT_READY", clock: () => clock, yieldTurn: async () => {}, wait: async ms => { calls.waits.push(ms); clock += ms; },
    settleCap: () => new Promise(() => {}), log: { info: l => calls.info.push(l), warn: l => calls.warn.push(l) },
  });
  return { bootStart, calls };
}
const pending = waiting => { const e = new Error("LIVING_UNIVERSE_STARTUP_POPULATION_PENDING"); e.waitingForWorker = waiting; return e; };

test("BT-2e livingBootStart polls a wait for the worker (more times than the retry cap) without blocking, then finishes; an ordinary pending keeps the cap", async () => {
  const waiting = bootHarness([pending(true), pending(true), pending(true), pending(true), pending(true), pending(true), true]);
  const outcome = await waiting.bootStart.beforeListen();
  assert.deepEqual(outcome, { ran: true, done: true, slices: 7, persistenceSettled: true });
  assert.deepEqual(waiting.calls.waits, [250, 250, 250, 250, 250, 250], "six polls, each an awaited timer (the event loop runs)");
  assert.deepEqual(waiting.calls.warn, []);
  assert.equal(waiting.calls.info.filter(l => /Start-up before logins: .*waiting for the persistence worker/.test(l)).length, 1, "said once");
  assert.match(waiting.calls.info.at(-1), /6 poll\(s\) waiting for the persistence worker/);
  // guard: an ordinary refusal (no flag) is still retried at most 3 times in a row and then the passes take over
  const refused = bootHarness([pending(false), pending(false), pending(false), pending(false), pending(false), true]);
  const stopped = await refused.bootStart.beforeListen();
  assert.equal(stopped.done, false);
  assert.deepEqual(refused.calls.waits, [1000, 1000, 1000]);
  // the wall-time cap still ends an endless wait
  const endless = bootHarness([pending(true)]);
  const capped = await endless.bootStart.beforeListen();
  assert.equal(capped.done, false);
  assert.match(capped.error, /not up after \d+ ms/);
});

