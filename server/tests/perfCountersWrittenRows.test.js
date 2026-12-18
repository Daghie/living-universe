"use strict";

// b29 perf M1 (PLAN-perf-scale-20261119 §3): each flush row in the 10 s telemetry window
// says how much of what it re-packed (JSON + fingerprint) really went to disk:
// writtenRows / writtenBytes / deletedRows next to serializedRows / serializedBytes.
// Measurement only: no save behaviour changes.

// Must precede every product import.
require("./helpers/testEnv")();

const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("path");

const repoRoot = path.join(__dirname, "..", "..");
const gameStore = require(path.join(repoRoot, "server/src/gameStore/index"));
const ledger = require(path.join(repoRoot, "server/src/utils/mainThreadBlockLedger"));

const TABLE = "mail";

test.after(() => {
  gameStore._closeSqliteForTests();
});

function windowRow(table) {
  return ledger.takeTelemetryWindow().rows.find(row => row.table === table);
}

test("the ledger keeps written rows and bytes apart from re-packed ones", () => {
  ledger._testing.reset();
  ledger.takeTelemetryWindow();
  ledger.recordFlushRows("npcRuntimeState", 900, 4_000_000, true,
    { writtenRows: 150, writtenBytes: 600_000, deletedRows: 2 });
  ledger.recordFlushRows("npcRuntimeState", 100, 400_000, true,
    { writtenRows: 10, writtenBytes: 50_000, deletedRows: 0 });
  // An older caller without the written figures still counts its re-pack.
  ledger.recordFlushRows("npcRuntimeState", 5, 1_000, false);
  const row = windowRow("npcRuntimeState");
  assert.equal(row.serializedRows, 1_005);
  assert.equal(row.serializedBytes, 4_401_000);
  assert.equal(row.writtenRows, 160);
  assert.equal(row.writtenBytes, 650_000);
  assert.equal(row.deletedRows, 2);
  assert.equal(row.maximumWrittenBytes, 600_000);
  assert.deepEqual(ledger.takeTelemetryWindow().rows, [], "the window is cleared when taken");
});

test("a flush re-packs touched rows but writes only the changed ones", () => {
  gameStore.ensureTable(TABLE);
  assert.equal(gameStore.write(TABLE, "/mailboxes", { m1: { unread: 7 }, m2: { unread: 1 }, m3: { unread: 2 } }).success, true);
  gameStore.flushTableSync(TABLE);
  ledger.takeTelemetryWindow();

  // A group-root write touches every row (full diff); only m2 really changes.
  assert.equal(gameStore.write(TABLE, "/mailboxes", { m1: { unread: 7 }, m2: { unread: 9 }, m3: { unread: 2 } }).success, true);
  gameStore.flushTableSync(TABLE);
  const row = windowRow(TABLE);
  assert.ok(row, "the flush recorded its rows");
  assert.ok(row.serializedRows >= 3, JSON.stringify(row));
  assert.equal(row.writtenRows, 1, "only the changed row goes to disk");
  assert.equal(row.writtenBytes, JSON.stringify({ unread: 9 }).length);
  assert.ok(row.writtenBytes < row.serializedBytes);
  assert.equal(row.deletedRows, 0);

  assert.equal(gameStore.remove(TABLE, "/mailboxes/m3").success, true);
  gameStore.flushTableSync(TABLE);
  const removed = windowRow(TABLE);
  assert.equal(removed.deletedRows, 1);
  assert.equal(removed.writtenRows, 0);
});
