"use strict";
// R38 21:39 (W37) required row: an economy edit made BETWEEN two faction-checkpoint attempts,
// while the first attempt's npcRuntimeState batch is still unacked, must be in the batch that
// is later reported durable.
//
// The k/k+1 sequence on 17d37373c: attempt k marks the edited source row and forces, but the
// owed short-circuit threw pending BEFORE writing them; attempt k+1 then saw "unchanged" and
// reported the OLD batch's ack durable, so the edit was never written and was lost on a crash
// (R2 economy-unmarked). This row pins the fix: the owed short-circuit is for a caller whose
// rows already rode the owed batch (refence); a force/marking caller writes first, and the
// batch it later waits on carries the edit.
//
// RED on 17d37373c: the second attempt throws pending before writing, so `written` stays
// ["open"] instead of ["open", "edited"].
require("./helpers/testEnv")();
const test = require("node:test");
const assert = require("node:assert/strict");
const A = "../src/space/npc/ambientTraffic/";
const held = { success: false, pending: true, busy: true, timedOut: true, errorMsg: "FLUSH_PENDING" };

// The store the runtime's persistState sees: every write is handed to the journal and stays
// pending until the test acknowledges it; the staged receipt answers isStagedDurable.
function slowLaneStore() {
  let writes = 0, acked = false;
  const written = [];
  const store = {
    ...require(A + "livingEconomyState"),
    writeState(state) {
      writes += 1;
      written.push(state.stationTrades.intent.status);
      return { success: true };
    },
    flushDurably() { return acked ? { success: true } : held; },
    stageDurably() {
      return { success: false, pending: true, errorMsg: "DURABLE_FLUSH_PENDING", table: "npcRuntimeState", epoch: writes + 1 };
    },
    isStagedDurable() { return acked; },
    isStagingEnabled() { return true; },
  };
  return { store, written, writes: () => writes, ack() { acked = true; } };
}

test("R38 W37: an edit made while the owed batch is unacked is written and in the batch reported durable", () => {
  const lane = slowLaneStore();
  const warnings = [];
  const runtime = require(A + "livingEconomyRuntime").createLivingEconomyRuntime({
    stateStore: lane.store, isShutdownInProgress: () => false,
    log: { info() {}, debug() {}, warn: m => warnings.push(String(m)), error: m => warnings.push(String(m)) },
  });
  const state = require(A + "livingEconomyState").buildDefaultState();
  state.createdAtMs = 1;
  state.stationTrades = { intent: { tradeID: "intent", status: "open" } };
  runtime._testing.setRuntimeStateForTest(state, 1000);
  const commit = runtime._testing.buildPulsePort().commitFactionSource;
  const intent = { sourceRecords: [{ collection: "stationTrades", id: "intent" }] };

  assert.throws(() => commit(intent), error => error.pending === true, "first attempt: the batch is owed");
  assert.deepEqual(lane.written, ["open"]);

  // The edit lands while that batch is still unacked. The checkpoint's next call sees the new
  // fingerprint, marks the row and forces: those rows are NOT in the owed batch.
  state.stationTrades.intent.status = "edited";
  assert.throws(() => commit(intent), error => error.pending === true, "the edited rows are fenced, not skipped");
  assert.deepEqual(lane.written, ["open", "edited"], "the edit is written while the owed batch is unacked");

  // Unchanged retries poll the batch that carries the edit; durable is never reported before
  // that ack lands, and the batch behind the report is the one holding the edit.
  assert.throws(() => commit(intent), error => error.pending === true, "no durable before the ack");
  lane.ack();
  commit(intent);
  assert.equal(lane.written.at(-1), "edited", "the batch reported durable contains the edit");
  assert.equal(warnings.filter(line => line.includes("gave up waiting")).length, 0, "the wait settled on the ack");
});

// R38 22:08 (W56, optional hardening after W36/W37): a force/marking caller that runs while an
// owed batch's receipt is still pending drops the old receipt before its normal write -> fence
// path, so no later refence poll can report that old receipt for rows it does not carry.
// This row is a safety pin, not a bite on dev: fenceEconomyState's pending branch already
// replaces owedDurableFence by construction (dropping the old staged receipt), which is R38's
// "not required" ruling; the hardening adds a second drop in the branch above. The row is
// green on dev and on this tree, and RED only when the old receipt survives both drops
// (remove the by-construction replacement on dev, or both drops here): then acking the OLD
// receipt settles the poll for rows the force caller wrote.
function perReceiptStore() {
  let epoch = 0;
  const acked = new Set();
  const written = [];
  const store = {
    ...require(A + "livingEconomyState"),
    writeState(state) {
      written.push(state.stationTrades.intent.status);
      return { success: true };
    },
    flushDurably() { return held; },
    stageDurably() {
      epoch += 1;
      return { success: false, pending: true, errorMsg: "DURABLE_FLUSH_PENDING", table: "npcRuntimeState", epoch };
    },
    isStagedDurable(staged) { return acked.has(staged.epoch); },
    isStagingEnabled() { return true; },
  };
  return { store, written, ack: value => acked.add(value) };
}

test("R38 W56: a force/marking caller drops the old owed receipt; a refence poll follows its own batch", () => {
  const lane = perReceiptStore();
  const runtime = require(A + "livingEconomyRuntime").createLivingEconomyRuntime({
    stateStore: lane.store, isShutdownInProgress: () => false,
    log: { info() {}, debug() {}, warn() {}, error() {} },
  });
  const state = require(A + "livingEconomyState").buildDefaultState();
  state.createdAtMs = 1;
  state.stationTrades = { intent: { tradeID: "intent", status: "open" } };
  runtime._testing.setRuntimeStateForTest(state, 1000);
  const commit = runtime._testing.buildPulsePort().commitFactionSource;
  const intent = { sourceRecords: [{ collection: "stationTrades", id: "intent" }] };

  // The first write posts an owed batch. It stages no receipt: a first write never stages early.
  assert.throws(() => commit(intent), error => error.pending === true, "first attempt: the batch is owed");
  assert.deepEqual(lane.written, ["open"]);

  // An unchanged retry takes receipt epoch 1 and polls it; this test keeps it unacked.
  assert.throws(() => commit(intent), error => error.pending === true, "the unchanged retry polls receipt 1");

  // The edit lands while receipt 1 is still pending. The force/marking caller drops it first,
  // then writes its own rows; they are not in receipt 1's batch.
  state.stationTrades.intent.status = "edited";
  assert.throws(() => commit(intent), error => error.pending === true, "the edited rows are fenced");
  assert.deepEqual(lane.written, ["open", "edited"]);

  // Receipt 1's ack must not report the force caller's rows durable.
  lane.ack(1);
  assert.throws(() => commit(intent), error => error.pending === true,
    "the old receipt's ack does not cover the force caller's rows");

  // The poll follows the receipt taken after the force write (epoch 2); its ack settles, and the
  // batch behind the report is the one holding the edit.
  lane.ack(2);
  commit(intent);
  assert.equal(lane.written.at(-1), "edited", "the batch reported durable contains the edit");
});

// R39 1 Dec 12:29 (W57, hardening nit on b1a6f976d): a retryable durable caller must name its
// fence - refence (its rows already rode the owed batch) or force (its rows are dirty). The
// only retryable persistState caller (livingFactionCheckpoint.js:61) always passes exactly one
// of the two. A future caller with NEITHER used to drop the owed receipt and then reach
// '!force && !dirty -> true' on a clean economy: a durable report with no write and no fence.
// RED on b1a6f976d (the call returns true). The guard refuses it as a programming error
// BEFORE the owed branch, so the receipt a later unchanged retry polls is still the owed one.
test("R39 W57: a retryable durable caller with neither refence nor force is refused, never answered true", () => {
  const lane = perReceiptStore();
  const runtime = require(A + "livingEconomyRuntime").createLivingEconomyRuntime({
    stateStore: lane.store, isShutdownInProgress: () => false,
    log: { info() {}, debug() {}, warn() {}, error() {} },
  });
  const state = require(A + "livingEconomyState").buildDefaultState();
  state.createdAtMs = 1;
  state.stationTrades = { intent: { tradeID: "intent", status: "open" } };
  runtime._testing.setRuntimeStateForTest(state, 1000);
  const commit = runtime._testing.buildPulsePort().commitFactionSource;
  const intent = { sourceRecords: [{ collection: "stationTrades", id: "intent" }] };
  // The live _testing hook takes (persistOptions) and stamps simNow itself
  // (marketFillRecoveryOwnAckFence.test.js:69). A (nowMs, options) call would pass nowMs
  // as options and never reach persistState with the fence shape.
  const futureShape = () => runtime._testing.persistStateForTest(
    { durable: true, retryable: true, caller: "test.retryable-no-fence" });

  // Clean economy, no owed batch: b1a6f976d answered true here.
  assert.throws(futureShape, error => /RETRYABLE_PERSIST_WITHOUT_FENCE/.test(error.message),
    "no unfenced true on a clean economy");
  assert.equal(lane.written.length, 0, "the refused call wrote nothing");

  // Establish the owed batch; an unchanged retry takes receipt 1 and keeps it unacked.
  assert.throws(() => commit(intent), error => error.pending === true, "first attempt: the batch is owed");
  assert.throws(() => commit(intent), error => error.pending === true, "the unchanged retry polls receipt 1");

  // The refused shape must not drop receipt 1 on its way out: acking it still settles the
  // unchanged retry. (On b1a6f976d the refused call drops the receipt and returns true; the
  // next poll stages receipt 2 and stays pending.)
  assert.throws(futureShape, error => /RETRYABLE_PERSIST_WITHOUT_FENCE/.test(error.message),
    "refused while an owed receipt exists, receipt untouched");
  lane.ack(1);
  commit(intent);
  assert.equal(lane.written.length, 1, "the owed batch was written once and no unwritten report was made");
});
