"use strict";

// Port 261126.2 piece P2a (save layer hand-merge of stock 261126.2 into LU's gameStore).
// Rows pin the three places where the merge joined a stock addition to an LU behaviour:
//   1. flushTableDurable is stock's new API (careerProgress, industryInstallSettlementState,
//      crimewatchRuntimeState await it); here it runs on LU's direct lane and answers only
//      once the batch is acknowledged by the worker.
//   2. ROW_GROUPS carries stock's new groups AND LU's own tables.
//   3. readDurable (stock) works on LU's fingerprint baseline: it reads SQLite (found by the P2a run: the
//      stock memory shortcut JSON.parsed a fingerprint -> READ_ERROR). Bite: LU_DURABLE_READ_FROM_MEMORY = true.
require("./helpers/testEnv")();

const test = require("node:test");
const assert = require("node:assert/strict");
const store = require("../src/gameStore");
const sqliteStore = require("../src/gameStore/sqliteStore");

const TABLE = "npcRuntimeState";

test.after(() => store._closeSqliteForTests());

test("flushTableDurable resolves only after the direct-lane batch is acknowledged", async () => {
  store.ensureTable(TABLE);
  assert.equal(store.flushTableSync(TABLE).success, true);
  assert.equal(store.write(TABLE, "/durA", { a: 1 }).success, true);
  const posted = store._flushTableAsyncForTests(TABLE);
  assert.equal(posted.success, true);
  assert.equal(store.isTableFlushInFlight(TABLE), true, "first batch waits for its ack");
  // A newer write behind the in-flight batch must be covered by the same durable answer.
  assert.equal(store.write(TABLE, "/durB", { b: 2 }).success, true);
  const result = await store.flushTableDurable(TABLE);
  assert.equal(result.success, true, JSON.stringify(result));
  assert.equal(store.isTableFlushInFlight(TABLE), false, "nothing left in flight after a durable answer");
  assert.equal(store._isTableDirtyForTests(TABLE), false, "nothing left dirty after a durable answer");
  const read = store.readPersisted(TABLE, "/durB");
  assert.equal(read.success, true);
  assert.deepEqual(read.data, { b: 2 });
  // Clean table: still a success, and a non-SQLite or disabled-worker caller still gets the sync answer.
  assert.equal((await store.flushTableDurable(TABLE)).success, true);
});

test("flushTableDurable on a held table is refused, not reported durable", async () => {
  store.ensureTable(TABLE);
  assert.equal(store.write(TABLE, "/heldRow", { h: 1 }).success, true);
  const release = store.holdTableFlush(TABLE);
  try {
    const result = await store.flushTableDurable(TABLE);
    assert.equal(result.success, false);
    assert.equal(result.errorMsg, "TABLE_FLUSH_HELD");
  } finally {
    release();
  }
  assert.equal(store.flushTableSync(TABLE).success, true);
});

test("ROW_GROUPS holds stock's new groups and LU's own tables", () => {
  const items = sqliteStore.rowGroupsFor("items");
  assert.ok(items.includes("__evejsIncursionLogisticsHealth"), "stock 261126.2 group");
  assert.ok(items.includes("__evejsInventoryGrantReceipts"), "pre-existing group");
  // stock 261130.2 retired the career system: the career groups are gone from ROW_GROUPS.
  assert.equal(sqliteStore.rowGroupsFor("miningLedger").includes("careerOreQuantities"), false);
  assert.equal(sqliteStore.rowGroupsFor("items").includes("__evejsCareerCombatOutcomes"), false);
  assert.ok(sqliteStore.rowGroupsFor("miningCustodyState").includes("holdingsByEntityID"), "LU table");
  assert.ok(sqliteStore.rowGroupsFor("capsuleerRecoveryState").includes("capsuleerPilotsV1"), "LU table");
  assert.ok(sqliteStore.rowGroupsFor("livingCorporationStock").includes("deploymentsByCorporationID"), "LU table");
  assert.ok(sqliteStore.rowGroupsFor("phantomBidState").includes("daily"), "LU table");
});

test("readDurable answers from SQLite (LU keeps row fingerprints in the flush baseline, not row JSON)", async () => {
  store.ensureTable(TABLE);
  assert.equal(store.flushTableSync(TABLE).success, true);
  assert.equal(store.write(TABLE, "/rdBase", { v: 1 }).success, true);
  assert.equal((await store.flushTableDurable(TABLE)).success, true);
  assert.equal(store.write(TABLE, "/rdBase", { v: 2 }).success, true);
  const posted = store._flushTableAsyncForTests(TABLE);
  assert.equal(posted.success, true);
  assert.equal(store.isTableFlushInFlight(TABLE), true, "the v2 batch is on the worker, unacknowledged");
  const durable = store.readDurable(TABLE, "/rdBase");
  assert.equal(durable.success, true, JSON.stringify(durable));
  // The worker may already have committed v2 while its ack still waits for this thread: both are durable values.
  assert.ok([1, 2].includes(durable.data.v), `a committed value, got ${JSON.stringify(durable.data)}`);
  assert.equal((await store.flushTableDurable(TABLE)).success, true);
  assert.deepEqual(store.readDurable(TABLE, "/rdBase").data, { v: 2 });
});

test("readDurable returns exactly the committed value while a newer one is only in memory; the newer one after commit+ack", async () => {
  store.ensureTable(TABLE);
  assert.equal(store.flushTableSync(TABLE).success, true);
  assert.equal(store.write(TABLE, "/detRow", { v: 1 }).success, true);
  assert.equal((await store.flushTableDurable(TABLE)).success, true);
  // v2 is staged in memory only: nothing was posted to the worker (no flush call, debounce not elapsed).
  assert.equal(store.write(TABLE, "/detRow", { v: 2 }).success, true);
  assert.equal(store.isTableFlushInFlight(TABLE), false, "nothing posted: v2 cannot be committed");
  assert.equal(store.read(TABLE, "/detRow").data.v, 2, "memory holds v2");
  const durable = store.readDurable(TABLE, "/detRow");
  assert.equal(durable.success, true, JSON.stringify(durable));
  assert.deepEqual(durable.data, { v: 1 }, "durable = exactly the committed v1, never the in-memory v2");
  assert.equal((await store.flushTableDurable(TABLE)).success, true);
  assert.deepEqual(store.readDurable(TABLE, "/detRow").data, { v: 2 });
});
