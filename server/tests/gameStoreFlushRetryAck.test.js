"use strict";

// Port 261115.2, coordinator ruling 2: a table that is still dirty when an earlier batch
// is acknowledged must not wait out a retry backoff (up to 60 s). The ack drops the
// waiting retry timer, starts the backoff over and arms the ordinary 2 s debounce.
//
// Direct lane (the default): the batch goes to the persistence worker and its ack runs
// handlePersistenceWorkerAcknowledged.
require("./helpers/testEnv")();

const test = require("node:test");
const assert = require("node:assert/strict");
const { setTimeout: delay } = require("node:timers/promises");
const store = require("../src/gameStore");

const TABLE = "npcRuntimeState";

async function until(predicate, message) {
  const deadline = Date.now() + 10_000;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await delay(10);
  }
  assert.fail(message);
}

test.after(() => store._closeSqliteForTests());

test("an ack of an earlier batch moves a still-dirty table off the retry backoff", async () => {
  store.ensureTable(TABLE);
  assert.equal(store.flushTableSync(TABLE).success, true);
  assert.equal(store.write(TABLE, "/ackA", { a: 1 }).success, true);
  const posted = store._flushTableAsyncForTests(TABLE);
  assert.equal(posted.success, true);
  assert.equal(store.isTableFlushInFlight(TABLE), true, "the first batch waits for its ack");

  // Rows written after the batch was taken, and the table behind a retry timer.
  assert.equal(store.write(TABLE, "/ackB", { b: 2 }).success, true);
  store._armFlushRetryForTests(TABLE);
  assert.equal(store._flushRetryStateForTests(TABLE).armed, true);
  assert.equal(store._flushRetryStateForTests(TABLE).delayMs, 4000);

  await until(() => !store.isTableFlushInFlight(TABLE), "the worker acknowledged the first batch");
  const state = store._flushRetryStateForTests(TABLE);
  assert.equal(state.armed, false, "the retry timer was dropped on the ack");
  assert.equal(state.delayMs, 0, "the backoff starts over");
  assert.equal(state.timer, true, "the ordinary debounce is armed for the dirty rows");
  assert.equal(store._isTableDirtyForTests(TABLE), true);

  assert.equal(store.flushTableSync(TABLE).success, true);
  assert.deepEqual(store.readPersisted(TABLE, "/ackB").data, { b: 2 });
});
