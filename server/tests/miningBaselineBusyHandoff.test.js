"use strict";
// perf-minerows (1 Nov 2026): the baseline handoff used to journal on the game thread at once, and
// when another table's batch held the database that INSERT waited for it (6 s, then 14 s x3 with
// "database is locked" on a played world). Now it parks behind the batch in flight and answers at once.
// Env corrected to the product default: queued durable fences are ON unless EVEJS_DURABLE_FENCE_QUEUE=0, and the lane
// env files (quiet.env, world.env) set that rollback switch. Parking behind a batch in flight is the queued-fence
// feature, so this test asks for it; the switch-off behaviour is pinned in miningBaselineBusyHandoffQueueOff.test.js.
require("./helpers/testEnv")({ durableFenceQueue: true });
const test = require("node:test");
const assert = require("node:assert/strict");
const database = require("../src/gameStore");
const { tapJournal } = require("./helpers/journalTap");
const sqliteStore = require("../src/gameStore/sqliteStore");
const miningRuntimeState = require("../src/services/mining/miningRuntimeState");

const TABLE = miningRuntimeState.MINING_RUNTIME_TABLE;
test.after(() => database._closeSqliteForTests());

test("flushPersistedBaselines behind another table's batch in flight journals nothing, then saves after it", async t => {
  database.ensureTable(TABLE);
  database.ensureTable("miningCustodyState");
  assert.equal(database.flushTableSync(TABLE).success, true);
  // another table's batch is in flight (the real worker acknowledges it on the event loop, later)
  assert.equal(database.write("miningCustodyState", "/busyFixture", { n: 1 }).success, true);
  const other = database.flushTableAsync("miningCustodyState");
  assert.equal(other.handedOff, true, "the other table's batch is in flight");

  const inserts = [];
  // b22 A2: the journal INSERT of the legacy lane or the submit of the direct lane.
  tapJournal(t, table => inserts.push(table));
  assert.equal(database.write(TABLE, "/systems/30009777/entities", {
    9777001: { entityID: 9777001, beltID: 1, remainingQuantity: 5, originalQuantity: 5 } }).success, true);

  const result = miningRuntimeState.flushPersistedBaselines();
  assert.equal(result.success, true);
  assert.deepEqual(inserts, [], "no journal INSERT (no wait for the database lock) while another batch is in flight");

  // once the other batch is acknowledged the parked save goes out by itself
  const deadline = Date.now() + 10_000;
  while (!inserts.includes(TABLE) && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 25));
  assert.ok(inserts.includes(TABLE), "the parked baseline save went out after the other batch");
  assert.equal(database.flushTableSync(TABLE).success, true);
  assert.equal(database.readPersisted(TABLE, "/systems/30009777/entities/9777001").data.remainingQuantity, 5);
});
