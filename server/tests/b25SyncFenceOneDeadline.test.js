"use strict";

// b25 (R3 arm 1, 15 Nov 2026): a default sync fence (no syncWaitMs) waits twice on the direct
// lane: first for the table's in-flight batch, then for its own. Each wait had its own 5 s, so
// on a disk stall one fence held the game thread 1.4 s + 5 s = 6.4 s (up to ~10 s). There is
// now ONE 5 s deadline across both waits. Nothing is acknowledged early: a wait that runs out
// is timed out / pending as before.
// Review M2 (16 Nov): the one deadline applies ONLY to the allow-listed LU tick-path callers
// (economy.checkpoint-438). Every other fence -- untagged stock EveJS callers, stock.custody --
// keeps 5 s per wait, so a slow success there never becomes a timeout.
//
// The real worker commits every batch. A wrapper around persistenceWorker.waitDirect records
// the timeout each wait is given and, on the first wait, blocks this thread 1.2 s to stand in
// for a slow in-flight batch.
require("./helpers/testEnv")({ persistenceDirect: true });

const test = require("node:test");
const assert = require("node:assert/strict");
const persistenceWorker = require("../src/gameStore/persistenceWorker");
const store = require("../src/gameStore");

const T = "shipDirt";                                   // non-LU table, as b22A2DirectStore
const LU_TICK = "economy.checkpoint-438";               // the allow-listed caller
const SLOW_MS = 1200;
const sleepSync = ms => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);

function recordWaits(t, { slowFirst = true } = {}) {
  const real = persistenceWorker.waitDirect;
  const calls = [];
  persistenceWorker.waitDirect = (seq, timeoutMs, caller) => {
    calls.push({ seq, timeoutMs });
    if (slowFirst && calls.length === 1) sleepSync(SLOW_MS);
    return real(seq, timeoutMs, caller);
  };
  t.after(() => { persistenceWorker.waitDirect = real; });
  return calls;
}

// One batch in flight (the main thread has not yielded, so it is not acknowledged yet), then
// new rows and a sync fence: the fence waits for the in-flight batch, then for its own.
function fenceOverInFlight(key, options) {
  store.ensureTable(T);
  assert.equal(store.write(T, `/${key}_a`, { n: 1 }).success, true);
  assert.equal(store.flushTableAsync(T).success, true);
  assert.equal(store.isTableFlushInFlight(T), true, "control: a batch is in flight");
  assert.equal(store.write(T, `/${key}_b`, { n: 2 }).success, true);
  return store.flushTableSync(T, options);
}

test("one deadline (allow-listed caller): the own-batch wait gets what is left of 5 s after the in-flight wait", t => {
  const calls = recordWaits(t);
  const result = fenceOverInFlight("one_deadline", { caller: LU_TICK });
  assert.equal(result.success, true, JSON.stringify(result));
  assert.equal(calls.length, 2, "two waits: the in-flight batch, then the fence's own batch");
  assert.ok(calls[0].timeoutMs <= 5000 && calls[0].timeoutMs > 4900, `first wait ~5 s: ${calls[0].timeoutMs}`);
  assert.ok(calls[1].timeoutMs <= 5000 - SLOW_MS + 50, `second wait is the remainder: ${calls[1].timeoutMs}`);
  assert.ok(calls[1].timeoutMs > 0, "and still positive");
  assert.ok(store.readPersisted(T, "/one_deadline_b").data, "the fence's rows are durable");
});

test("rollback EVEJS_SYNC_FENCE_ONE_DEADLINE=0: each wait gets the worker default again", t => {
  process.env.EVEJS_SYNC_FENCE_ONE_DEADLINE = "0";
  t.after(() => { delete process.env.EVEJS_SYNC_FENCE_ONE_DEADLINE; });
  const calls = recordWaits(t, { slowFirst: false });
  assert.equal(fenceOverInFlight("rollback", { caller: LU_TICK }).success, true);
  assert.deepEqual(calls.map(call => call.timeoutMs), [undefined, undefined]);
});

test("an opted-in #430a fence (syncWaitMs) keeps its own budget", t => {
  const calls = recordWaits(t, { slowFirst: false });
  assert.equal(fenceOverInFlight("optin", { caller: "test.b25", syncWaitMs: 250 }).success, true);
  for (const call of calls) assert.ok(call.timeoutMs <= 250, `budget wait, not 5 s: ${call.timeoutMs}`);
});

test("a deadline that ran out is timed out and keeps the rows dirty; the next fence lands them", t => {
  // Review M1: the second wait must be handed the remainder by production code (finite, < 5 s);
  // it then reports the deadline as spent. The result is asserted unconditionally.
  const real = persistenceWorker.waitDirect;
  const calls = [];
  persistenceWorker.waitDirect = (seq, timeoutMs, caller) => {
    calls.push({ seq, timeoutMs });
    if (calls.length === 1) { sleepSync(50); return real(seq, timeoutMs, caller); }
    return { durable: false, timedOut: true, error: "persistence worker direct wait timed out" };
  };
  t.after(() => { persistenceWorker.waitDirect = real; });
  const result = fenceOverInFlight("ranout", { caller: LU_TICK });
  persistenceWorker.waitDirect = real;
  assert.equal(calls.length, 2, "two waits: the in-flight batch, then the fence's own batch");
  assert.ok(Number.isFinite(calls[1].timeoutMs) && calls[1].timeoutMs < 5000,
    `the own-batch wait was given the remainder, not the 5 s default: ${calls[1].timeoutMs}`);
  assert.equal(result.success, false, JSON.stringify(result));
  assert.equal(result.timedOut, true, JSON.stringify(result));
  assert.equal(result.busy, true, "timed out reads as busy (retryable), not as a failed write");
  // The batch stays queued in the worker: the next fence lands the rows.
  assert.equal(store.flushTableSync(T, { caller: LU_TICK }).success, true);
  assert.ok(store.readPersisted(T, "/ranout_b").data, "the rows landed");
});

// A slow disk: the in-flight batch takes SLOW_MS, and the fence's own batch is acknowledged
// ACK_MS after that. ACK_MS fits a full 5 s wait but not what is left of one 5 s deadline.
// The model returns as soon as the given wait would have seen the ack (no 4 s sleep).
const ACK_MS = 4000;
function slowDisk(t) {
  const real = persistenceWorker.waitDirect;
  const calls = [];
  persistenceWorker.waitDirect = (seq, timeoutMs, caller) => {
    calls.push({ seq, timeoutMs });
    if (calls.length === 1) { sleepSync(SLOW_MS); return real(seq, timeoutMs, caller); }
    const given = timeoutMs === undefined ? 5000 : timeoutMs;
    if (given < ACK_MS) return { durable: false, timedOut: true, error: "persistence worker direct wait timed out" };
    return real(seq, timeoutMs, caller);
  };
  t.after(() => { persistenceWorker.waitDirect = real; });
  return calls;
}

test("M2: an untagged (stock EveJS) fence with a slow but successful two-batch wait still succeeds, 5 s per wait", t => {
  const calls = slowDisk(t);
  const result = fenceOverInFlight("untagged_slow", undefined);
  assert.equal(result.success, true, `a slow success stays a success: ${JSON.stringify(result)}`);
  assert.deepEqual(calls.map(call => call.timeoutMs), [undefined, undefined], "each wait gets the worker default");
  assert.ok(store.readPersisted(T, "/untagged_slow_b").data, "the fence's rows are durable");
});

test("M2: a labelled caller outside the allow-list also keeps 5 s per wait", t => {
  const calls = slowDisk(t);
  const result = fenceOverInFlight("other_label", { caller: "npc.wreck-abandon" });
  assert.equal(result.success, true, JSON.stringify(result));
  assert.deepEqual(calls.map(call => call.timeoutMs), [undefined, undefined]);
});

test("M2: the allow-listed caller on the same slow disk gets the single deadline and is timed out", t => {
  const calls = slowDisk(t);
  const result = fenceOverInFlight("allow_slow", { caller: LU_TICK });
  assert.ok(Number.isFinite(calls[1].timeoutMs) && calls[1].timeoutMs <= 5000 - SLOW_MS + 50,
    `own-batch wait is the remainder: ${calls[1].timeoutMs}`);
  assert.equal(result.success, false, JSON.stringify(result));
  assert.equal(result.timedOut, true);
  assert.equal(result.busy, true);
  assert.equal(store.flushTableSync(T, { caller: LU_TICK }).success, true, "the next fence lands it");
  assert.ok(store.readPersisted(T, "/allow_slow_b").data);
});

test("the stock custody fence keeps a full 5 s per wait (it rolls back on a throw)", t => {
  const calls = recordWaits(t, { slowFirst: false });
  assert.equal(fenceOverInFlight("custody", { caller: "stock.custody" }).success, true);
  assert.deepEqual(calls.map(call => call.timeoutMs), [undefined, undefined]);
});
