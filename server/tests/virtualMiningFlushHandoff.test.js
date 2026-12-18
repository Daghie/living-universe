"use strict";
// An off-grid mining batch is durable on return through the journal handoff;
// a blocked handoff waits cooperatively, retaining its exact receipt for retry.
const test = require("node:test");
const assert = require("node:assert/strict");
const { createVirtualMiningTransactionService } = require("../src/services/mining/virtualMiningTransactions");

function makeRepository(handoff) {
  const rows = { "/systems/30000142": { entities: { 9001: { beltID: 40000001, remainingQuantity: 500, revision: 0 } } } };
  const calls = { async: 0, sync: 0 };
  const repository = {
    read: (_table, at) => ({ success: true, data: rows[at] }),
    write: (_table, at, value) => { rows[at] = JSON.parse(JSON.stringify(value)); return { success: true }; },
    flushTableSync: () => { calls.sync += 1; return { success: true }; },
  };
  if (handoff) repository.flushTableAsync = () => { calls.async += 1; return handoff(); };
  return { repository, calls };
}

function mine(repository, n = 1) {
  return createVirtualMiningTransactionService({ repository, tableName: "miningRuntimeState" })
    .applyPersistedMiningBatch({ transactionID: `tx-${n}`, eventID: `ev-${n}`, systemID: 30000142, beltID: 40000001,
      allocations: [{ entityID: 9001, requestedQuantity: 10 }] }, { isSystemSceneLoaded: () => false, nowMs: 1 });
}

test("an accepted handoff commits the batch without a synchronous flush", () => {
  const { repository, calls } = makeRepository(() => ({ success: true, flushed: true, handedOff: true }));
  assert.equal(mine(repository).success, true);
  assert.deepEqual(calls, { async: 1, sync: 0 });
});

// Owner decision 24 Oct 2026: wait without freezing before publishing ore.
test("a handoff blocked behind an in-flight batch retains pending work without synchronous flush", () => {
  let blocked = true;
  const { repository, calls } = makeRepository(() => blocked
    ? { success: true, blocked: true, pendingDirty: true } : { success: true, handedOff: true });
  const pending = mine(repository);
  assert.equal(pending.success, false); assert.equal(pending.pending, true);
  assert.deepEqual(calls, { async: 1, sync: 0 });
  blocked = false;
  const completed = mine(repository);
  assert.equal(completed.success, true); assert.equal(completed.idempotent, true);
  assert.deepEqual(completed.data, pending.data);
  assert.deepEqual(calls, { async: 2, sync: 0 });
});

test("a repository without the handoff still flushes synchronously", () => {
  const { repository, calls } = makeRepository(null);
  assert.equal(mine(repository).success, true);
  assert.deepEqual(calls, { async: 0, sync: 1 });
});

// b26 (RUN 2 follow-up 2): the cargo-debit fence was the one unbudgeted flushTableAsync on
// miningRuntimeState, so it finished the whole open diff cursor (~2.8 MB, p95 268 ms) in one turn.
// It already answers pendingDirty as DURABLE_FLUSH_PENDING and retries, so it spends one slice now.
test("the cargo-debit fence asks for a budgeted handoff (one diff slice, pending until the cursor commits)", () => {
  let options = null;
  const { repository } = makeRepository(() => ({ success: true, flushed: true, handedOff: true }));
  const handoff = repository.flushTableAsync;
  repository.flushTableAsync = (table, opts) => { options = opts; return handoff(table, opts); };
  assert.equal(mine(repository).success, true);
  assert.equal(options.queue, true);
  assert.equal(options.budgeted, true);
});
