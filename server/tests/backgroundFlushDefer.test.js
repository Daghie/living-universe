"use strict";
require("./helpers/testEnv")({ durableFenceQueue: true });
const test = require("node:test"), assert = require("node:assert/strict");
const { setTimeout: delay } = require("node:timers/promises");
const database = require("../src/gameStore");
const sqliteStore = require("../src/gameStore/sqliteStore");
const { waitForSave } = require("./helpers/finishPending");
const { tapJournal } = require("./helpers/journalTap");

// #272: a debounced save that starts its journal INSERT while the persistence
// worker applies another table's batch waits on the shared SQLite writer lock,
// on the game thread (1.1-1.3 s xEveRuntime and miningRuntimeState INSERTs in
// the bundle 14 log). Nobody waits on a debounced save, so it now follows the
// acknowledgment instead. The work counted here is journal INSERTs started
// while a batch is in flight: 1 on the base, 0 now.
const BUSY = "npcRuntimeState";
const BACKGROUND = "miningRuntimeState";

function countJournalInserts(t) {
  const started = [];
  // b22 A2: on the direct lane (default) a "journal INSERT" is the submit to the worker;
  // the tap sees whichever lane carries the batch.
  tapJournal(t, table => started.push({ table, whileBusy: database.isTableFlushInFlight(BUSY) }));
  return started;
}

// The worker can finish on its thread, but this synchronous fixture keeps the
// owning event loop from consuming the acknowledgment until it awaits.
function holdBusyBatch(sequence) {
  assert.equal(database.write(BUSY, "/deferFixture", { sequence }).success, true);
  const handoff = database.flushTableAsync(BUSY);
  assert.equal(handoff.success, true);
  assert.equal(handoff.handedOff, true, "the busy table's batch is in flight");
}

async function settle(label) {
  const deadline = Date.now() + 10000;
  while (database.isTableFlushInFlight() || database.getShutdownNeeds().unflushedWrites) {
    if (Date.now() > deadline) throw new Error(`${label}: saves stayed pending past the fixture deadline`);
    await delay(10);
  }
}

function persisted(table, pathKey) {
  const result = database.readPersisted(table, pathKey);
  return result && result.success ? result.data : undefined;
}

test("a debounced save waits for the worker's acknowledgment instead of the writer lock", async t => {
  database.ensureTable(BACKGROUND);
  assert.equal(database.flushTableSync(BUSY).success, true);
  assert.equal(database.flushTableSync(BACKGROUND).success, true);
  const started = countJournalInserts(t);
  t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: 1800000000000 });
  holdBusyBatch(1);
  assert.equal(database.write(BACKGROUND, "/deferFixture", { sequence: 1 }).success, true);
  t.mock.timers.tick(2000); // the debounce fires while the busy batch is unacknowledged
  const busyInserts = started.filter(entry => entry.table === BACKGROUND && entry.whileBusy);
  assert.equal(busyInserts.length, 0, "no journal INSERT while another batch holds the writer");
  t.mock.timers.reset();
  await waitForSave(BUSY);
  await settle("deferred save");
  assert.equal(started.filter(entry => entry.table === BACKGROUND).length, 1, "the deferred save lands once");
  assert.deepEqual(persisted(BACKGROUND, "/deferFixture"), { sequence: 1 });
});

test("a debounced save behind a worker that stays busy still lands after the bound", async t => {
  database.ensureTable(BACKGROUND);
  await settle("previous case");
  const started = countJournalInserts(t);
  t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: 1800000100000 });
  holdBusyBatch(2);
  assert.equal(database.write(BACKGROUND, "/deferFixture", { sequence: 2 }).success, true);
  t.mock.timers.tick(2000);
  assert.equal(started.filter(entry => entry.table === BACKGROUND).length, 0);
  t.mock.timers.tick(9999);
  assert.equal(started.filter(entry => entry.table === BACKGROUND).length, 0, "still inside the bound");
  t.mock.timers.tick(1);
  assert.equal(started.filter(entry => entry.table === BACKGROUND).length, 1, "the bound forces the save");
  t.mock.timers.reset();
  await waitForSave(BUSY);
  await settle("bounded save");
  assert.deepEqual(persisted(BACKGROUND, "/deferFixture"), { sequence: 2 });
});

test("a debounced save with nothing in flight is not deferred", async t => {
  database.ensureTable(BACKGROUND);
  await settle("previous case");
  const started = countJournalInserts(t);
  t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: 1800000200000 });
  assert.equal(database.write(BACKGROUND, "/deferFixture", { sequence: 3 }).success, true);
  t.mock.timers.tick(2000);
  assert.equal(started.filter(entry => entry.table === BACKGROUND).length, 1);
  t.mock.timers.reset();
  await settle("idle save");
  assert.deepEqual(persisted(BACKGROUND, "/deferFixture"), { sequence: 3 });
});
