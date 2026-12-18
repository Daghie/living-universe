"use strict";

// Port 261126.2, W5 S-1 (R32 sec 11, on r91): the start-up fence after the worker's acknowledgement re-stages a QUEUED checkpoint (the start-up kept adding
// rows while the worker held the first batch, so 'nothing owed' is not guaranteed: the 1,202 ms game-thread fence at boot on r89/r90), at most
// 3 rounds per fence, then today's synchronous fence. Counter + log of rounds and bound hits. Rollback EVEJS_LU_STARTUP_FENCE_RESTAGES=0 = r90.
// RED on af0ee6dd9 (r90): row (a) - the first acknowledgement ran the synchronous fence. OWNER NOTE: boot is NOT faster; the game thread blocks less.

const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");

const { createRetirementRuntime } = require(path.join(__dirname, "../src/space/npc/ambientTraffic/livingRetirementRuntime"));

// owedRounds: how many queued stagings AFTER the first one still find rows owed (answer pending again) before one finds nothing.
function harness({ owedRounds = 0 } = {}) {
  const calls = { queued: 0, sync: 0, info: [], markFullRewrite: 0 };
  let epoch = 10;
  let owed = owedRounds;
  const store = {
    journalEpoch: () => epoch,
    flushDurably(options = {}) {
      if (options.queue === true) {
        calls.queued += 1;
        if (calls.queued === 1) return { success: false, pending: true, epoch, completion: Promise.resolve() };
        if (owed > 0) { owed -= 1; return { success: false, pending: true, epoch, completion: Promise.resolve() }; }
        return { success: true };
      }
      calls.sync += 1;
      return { success: true };
    },
  };
  const runtime = createRetirementRuntime({
    getState: () => ({}), setState() {}, markRetirementDirty() {}, markRetirementRemoved() {}, markFlightDirty() {},
    markFullRewrite: () => { calls.markFullRewrite += 1; }, markMetaDirty() {},
    persistState: () => true, livingStateStore: store,
    log: { warn() {}, info: line => calls.info.push(line) },
  });
  return { runtime, calls, ack: () => { epoch += 1; } };
}
const attempt = (h, nowMs = 1000) => h.runtime.persistStartupDurably(nowMs, { label: "startup" });

test("(a) rows owed after an acknowledgement are re-staged QUEUED - no synchronous fence while a re-stage can still answer (RED on af0ee6dd9: sync ran at the first ack)", () => {
  const h = harness({ owedRounds: 2 });
  assert.equal(attempt(h), false);                       // first stage, pending
  h.ack(); assert.equal(attempt(h), false, "ack 1: rows owed -> a queued re-stage, still pending");
  assert.equal(h.calls.sync, 0, "no synchronous fence at the first acknowledgement");
  assert.equal(attempt(h), false, "before the next acknowledgement a retry does nothing");
  assert.equal(h.calls.queued, 2);
  h.ack(); assert.equal(attempt(h), false, "ack 2: still owed -> re-stage 2");
  h.ack(); assert.equal(attempt(h), true, "ack 3: re-stage 3 finds nothing owed -> durable");
  assert.deepEqual({ sync: h.calls.sync, queued: h.calls.queued }, { sync: 0, queued: 4 });
  assert.deepEqual(h.runtime.startupFenceStats(), { restages: 3, restagesPending: 2, boundHits: 0, syncCalls: 0 });
  assert.equal(h.runtime.startupFenceWaiting(), false);
});

test("(b) bound: rows always owed -> exactly 3 queued re-stages, then ONE synchronous fence, counted and logged", () => {
  const h = harness({ owedRounds: 99 });
  assert.equal(attempt(h), false);
  for (let round = 1; round <= 3; round += 1) { h.ack(); assert.equal(attempt(h), false, `re-stage ${round}`); }
  assert.equal(h.calls.sync, 0, "three re-stages ran, none synchronous");
  h.ack(); assert.equal(attempt(h), true, "after the bound: today's synchronous fence");
  assert.deepEqual({ sync: h.calls.sync, queued: h.calls.queued }, { sync: 1, queued: 4 });
  assert.deepEqual(h.runtime.startupFenceStats(), { restages: 3, restagesPending: 3, boundHits: 1, syncCalls: 1 });
  assert.ok(h.calls.info.some(line => /bound hit 1/.test(line) && /3 queued re-stage/.test(line)), h.calls.info.join(" | "));
  // the next start-up fence starts again from a first stage
  assert.equal(attempt(h), false);
  assert.equal(h.calls.queued, 5);
});

test("(c) rollback EVEJS_LU_STARTUP_FENCE_RESTAGES=0: the synchronous fence right after the acknowledgement (as r90); an invalid value keeps 3", () => {
  const previous = process.env.EVEJS_LU_STARTUP_FENCE_RESTAGES;
  try {
    process.env.EVEJS_LU_STARTUP_FENCE_RESTAGES = "0";
    const off = harness({ owedRounds: 99 });
    assert.equal(attempt(off), false);
    off.ack(); assert.equal(attempt(off), true);
    assert.deepEqual({ sync: off.calls.sync, queued: off.calls.queued }, { sync: 1, queued: 1 });
    assert.deepEqual(off.runtime.startupFenceStats(), { restages: 0, restagesPending: 0, boundHits: 0, syncCalls: 1 });
    process.env.EVEJS_LU_STARTUP_FENCE_RESTAGES = "banana";
    const bad = harness({ owedRounds: 99 });
    attempt(bad); for (let i = 0; i < 3; i += 1) { bad.ack(); attempt(bad); }
    assert.equal(bad.calls.sync, 0);
    process.env.EVEJS_LU_STARTUP_FENCE_RESTAGES = "1";
    const one = harness({ owedRounds: 99 });
    attempt(one); one.ack(); attempt(one); one.ack();
    assert.equal(attempt(one), true);
    assert.equal(one.calls.sync, 1, "a bound of 1: one re-stage, then the synchronous fence");
  } finally {
    if (previous === undefined) delete process.env.EVEJS_LU_STARTUP_FENCE_RESTAGES; else process.env.EVEJS_LU_STARTUP_FENCE_RESTAGES = previous;
  }
});

test("(d) the population mark is still staged once: re-stages never re-mark the full rewrite", () => {
  const h = harness({ owedRounds: 2 });
  assert.equal(h.runtime.persistStartupDurably(1, { label: "startup", fullRewrite: true }), false);
  for (let i = 0; i < 3; i += 1) { h.ack(); h.runtime.persistStartupDurably(2 + i, { label: "startup", fullRewrite: true }); }
  assert.equal(h.calls.markFullRewrite, 1);
});
