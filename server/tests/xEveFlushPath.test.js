"use strict";

// The X-Eve ledger commits synchronously on the tick thread, so the cost of a
// commit has to stay flat in the size of xEveRuntime.
//
// It does today: markRowDirty routes both /meta and /receiptsByOperationID/<id>
// to dirtyRowKeys rather than fullDirty, nothing sets a transient path on the
// table, and flushSqliteTable's incremental path re-serializes only the rows
// that were touched. Measured on a scratch store, an ordinary commit costs
// 0.5-0.9 ms whether the table holds 1,000 receipts or 20,000.
//
// Nothing detects the loss of that property. A new root write(), a whole-group
// write, or a transient path on this table would silently drop every commit onto
// the full path, which flattens and re-serializes the entire table -- 34 ms at
// the 20,000-row receipt ceiling, and growing linearly past it.
//
// This does not assert a duration. It asserts the work: explodeToRows is the
// whole-table flatten, and an incremental commit must not call it at all.
// docs/SQLITE-WRITE-DIAGNOSTICS.md records the measurements and the incident
// that prompted them.

require("./helpers/isolatedGameStore");
const test = require("node:test");
const assert = require("node:assert/strict");
const { performance } = require("node:perf_hooks");
const database = require("../src/gameStore");
const sqliteStore = require("../src/gameStore/sqliteStore");
const xEveState = require("../src/services/xEve/xEveState");

const RECEIPT_COUNT = 20000; // the xEveRuntime receipt retention ceiling

function seedReceipts(store, count) {
  for (let i = 0; i < count; i += 1) {
    store.saveReceipt({
      operationID: `op-${i}`,
      accountID: `acct-${i % 64}`,
      amount: 1000 + i,
      currency: "ISK",
      recordedAtMs: 1700000000000 + i,
      detail: { kind: "mining-payout", note: `seeded receipt ${i}` },
    });
  }
}

test("an X-Eve commit does not re-serialize the whole ledger", (t) => {
  const store = xEveState.createStateStore();
  store.ensureInitialized(1700000000000);
  seedReceipts(store, RECEIPT_COUNT);
  store.flushDurably(); // drain the seeding, so the next flush is one commit

  const before = { ...database._flushStatsForTests };
  let wholeTableFlattens = 0;
  const explodeToRows = sqliteStore.explodeToRows;
  t.mock.method(sqliteStore, "explodeToRows", (table, snapshot) => {
    if (table === xEveState.TABLE_NAME) wholeTableFlattens += 1;
    return explodeToRows(table, snapshot);
  });

  // Exactly what xEveLedger does before each flushDurably(): one receipt row
  // and the meta row.
  store.saveReceipt({
    operationID: "commit-probe",
    accountID: "acct-1",
    amount: 42,
    currency: "ISK",
    recordedAtMs: 1700000000000,
    detail: { kind: "probe" },
  });
  store.saveMeta({ ...store.getMeta(), updatedAtMs: 1700000001000 });

  const start = performance.now();
  store.flushDurably();
  const elapsed = performance.now() - start;
  const after = database._flushStatsForTests;

  t.diagnostic(
    `commit against ${RECEIPT_COUNT} receipts: ${elapsed.toFixed(1)} ms, ` +
    `${wholeTableFlattens} whole-table flattens`,
  );

  assert.equal(wholeTableFlattens, 0, "the commit flattened the whole table");
  assert.equal(after.partial, before.partial + 1, "the commit left the incremental path");
  assert.equal(after.full, before.full, "the commit took the full path");

  // The commit is still durable and still correct.
  assert.equal(store.getReceipt("commit-probe").amount, 42);
  assert.equal(store.countReceipts(), RECEIPT_COUNT + 1);
});
