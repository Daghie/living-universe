"use strict";
// perf-markerfix (1 Nov 2026): the other side of miningBaselineBusyHandoff.test.js. EVEJS_DURABLE_FENCE_QUEUE=0 is the
// documented rollback switch for queued durable fences (gameStore/index.js, DURABLE_FENCE_QUEUE); the lane env files
// (tests/quiet.env, tests/world.env) set it because tick-loop suites cannot wait for a worker acknowledgment. With it
// off the baseline hand-off does NOT park: flushTableAsync runs flushTable at once and the journal INSERT happens on
// the calling (game) thread even while another table's batch is in flight -- the pre-queue behaviour the switch
// restores. This is not the default; the default (queue on) is pinned to park in the sibling test.
require("./helpers/testEnv")({ durableFenceQueue: false }); // whatever the lane env says, this file is about the switch being off
const test = require("node:test");
const assert = require("node:assert/strict");
const database = require("../src/gameStore");
const { tapJournal } = require("./helpers/journalTap");
const sqliteStore = require("../src/gameStore/sqliteStore");
const miningRuntimeState = require("../src/services/mining/miningRuntimeState");

const TABLE = miningRuntimeState.MINING_RUNTIME_TABLE;
test.after(() => database._closeSqliteForTests());

test("with the queued-fence switch OFF (rollback) the baseline hand-off journals at once, on the calling thread, beside a batch in flight", t => {
  assert.equal(database.isDurableFenceQueueEnabled(), false, "the rollback switch is off in this file");
  database.ensureTable(TABLE);
  database.ensureTable("miningCustodyState");
  assert.equal(database.flushTableSync(TABLE).success, true);
  assert.equal(database.write("miningCustodyState", "/busyFixture", { n: 1 }).success, true);
  assert.equal(database.flushTableAsync("miningCustodyState").handedOff, true, "the other table's batch is in flight");

  const inserts = [];
  // b22 A2: the legacy journal INSERT or the direct lane's submit; both happen inside the call.
  tapJournal(t, table => inserts.push(table));
  assert.equal(database.write(TABLE, "/systems/30009778/entities", {
    9778001: { entityID: 9778001, beltID: 1, remainingQuantity: 5, originalQuantity: 5 } }).success, true);

  assert.equal(miningRuntimeState.flushPersistedBaselines().success, true);
  assert.deepEqual(inserts, [TABLE], "journaled synchronously inside the call: no parking without the queue");
});
