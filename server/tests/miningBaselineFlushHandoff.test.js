"use strict";

// The boot-time mining baseline flush hands the batch to the persistence journal
// instead of flushing synchronously.
//
// livingUniverseRuntime.initialize seeds every active duty site with
// `flush: false` and then calls flushPersistedBaselines once. That one call was a
// flushTableSync on miningRuntimeState, and on a played world it blocked the
// boot tick for 654 ms: a seeded system row carries its virtual-mining receipt
// ring, so each one is ~700 KB, and the sync path applied every such row on the
// main connection. Baseline rows are reconstructible (see handOffBaselineFlush
// in miningRuntimeState.js), so the journal handoff is the right boundary.

require("./helpers/isolatedGameStore");
const test = require("node:test");
const assert = require("node:assert/strict");
const database = require("../src/gameStore");
const mainThreadBlockLedger = require("../src/utils/mainThreadBlockLedger");
const miningRuntimeState = require("../src/services/mining/miningRuntimeState");

const TABLE = miningRuntimeState.MINING_RUNTIME_TABLE;

test("flushPersistedBaselines hands off without a synchronous flush", (t) => {
  const systemID = 30009999;
  const entities = {
    "9000001": { entityID: 9000001, remainingQuantity: 1000, originalQuantity: 1000 },
  };
  database.ensureTable(TABLE);
  const written = database.write(TABLE, `/systems/${systemID}/entities`, entities);
  assert.equal(written.success, true);

  const calls = { sync: 0, async: 0 };
  const originalSync = database.flushTableSync;
  const originalAsync = database.flushTableAsync;
  database.flushTableSync = (...args) => {
    calls.sync += 1;
    return originalSync(...args);
  };
  database.flushTableAsync = (...args) => {
    calls.async += 1;
    return originalAsync(...args);
  };
  t.after(() => {
    database.flushTableSync = originalSync;
    database.flushTableAsync = originalAsync;
  });
  mainThreadBlockLedger._testing.reset();

  const result = miningRuntimeState.flushPersistedBaselines();

  assert.equal(result.success, true);
  assert.equal(calls.async, 1);
  assert.equal(calls.sync, 0);
  assert.equal(
    mainThreadBlockLedger.summarize().byLabel
      .some((entry) => entry.label === `gameStore.flushTableSync:${TABLE}`),
    false,
  );

  // The handoff journaled the batch; a later synchronous flush (shutdown's, in
  // production) finds nothing left to write and the row is on disk.
  database.flushTableSync = originalSync;
  assert.equal(originalSync(TABLE).success, true);
  const persisted = database.readPersisted(TABLE, `/systems/${systemID}/entities`);
  assert.equal(persisted.success, true);
  assert.deepEqual(persisted.data, entities);
});
