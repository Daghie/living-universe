"use strict";
const assert = require("node:assert/strict");

// The real worker may finish on its thread, but the owning event loop cannot
// acknowledge it during this synchronous fixture. No delay or large table is
// needed to reproduce a second dirty batch behind the store's single flight.
// The dirty row the fixture writes. On a v35 typed store (EVEJS_TEST_STORE_V35=1) an undeclared key is
// refused, and a refused row holds every later batch behind it, so miningRuntimeState uses its declared
// /beltGenerationsKept marker instead. Other tables keep the legacy fixture key.
function busyFixture(table, sequence) {
  if (process.env.EVEJS_TEST_STORE_V35 === "1" && table === "miningRuntimeState") {
    return { path: "/beltGenerationsKept", value: { version: 1, sinceMs: sequence } };
  }
  return { path: "/busyFlushFixture", value: { sequence } };
}
// The marker is a PRODUCT row (miningRuntimeState.resetPersistedBeltAsteroidState reads it to decide
// whether a reset drops belt generations). If the fixture created it, releaseBusyFixture removes it again.
let markerCreated = false, markerBefore = null;
function writeBusyFixture(repository, table, sequence) {
  const row = busyFixture(table, sequence);
  if (row.path === "/beltGenerationsKept" && !markerCreated) {
    const existing = repository.read(table, row.path);
    if (existing.success && existing.data) markerBefore = structuredClone(existing.data);
    else markerCreated = true;
  }
  return repository.write(table, row.path, row.value);
}

function startBusyFlush(repository, table) {
  assert.equal(repository.flushTableSync(table).success, true);
  assert.equal(writeBusyFixture(repository, table, 1).success, true);
  const first = repository.flushTableAsync(table);
  assert.equal(first.success, true);
  assert.equal(first.handedOff, true, "the first batch is tracked in flight");
  // Legacy lane: the journal INSERT made the handoff durable, nothing left pending. Direct lane
  // (default): the batch is posted and counts as pending until the worker acknowledges it.
  assert.equal(first.pendingDirty, process.env.EVEJS_PERSISTENCE_DIRECT !== "0");
  assert.equal(writeBusyFixture(repository, table, 2).success, true);
  const queued = repository.flushTableAsync(table);
  assert.equal(queued.success, true);
  assert.equal(queued.blocked, true);
  assert.equal(queued.pendingDirty, true);
  assert.equal(queued.rows, 0, "the new dirty row has not crossed a durable fence");
  return queued;
}

function releaseBusyFixture(repository, table) {
  if (markerBefore) {
    const saved = markerBefore; markerBefore = null;
    assert.equal(repository.write(table, "/beltGenerationsKept", saved).success, true);
  }
  if (!markerCreated) return;
  markerCreated = false;
  assert.equal(repository.remove(table, "/beltGenerationsKept").success, true);
}

module.exports = { startBusyFlush, writeBusyFixture, releaseBusyFixture };
