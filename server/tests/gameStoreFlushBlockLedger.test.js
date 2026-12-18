"use strict";

// The debounced and handoff flush paths insert the batch into the persistence
// journal on the main SQLite connection, exactly as the synchronous path does.
// Only flushTableSync reported to the block ledger, so a multi-second stall made
// by a large journal insert was logged as "blocked 0.0 ms".

// Must precede every product import.
require("./helpers/testEnv")();

const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("path");

const repoRoot = path.join(__dirname, "..", "..");
const gameStore = require(path.join(repoRoot, "server/src/gameStore/index"));
const mainThreadBlockLedger = require(path.join(repoRoot, "server/src/utils/mainThreadBlockLedger"));

const TABLE = "mail";
const entry = label => mainThreadBlockLedger.summarize().byLabel.find(row => row.label === label);

test.after(() => {
  gameStore._closeSqliteForTests();
});

test("a handoff flush reports its journal insert to the block ledger", () => {
  gameStore.ensureTable(TABLE);
  mainThreadBlockLedger._testing.reset();
  assert.equal(gameStore.write(TABLE, "/mailboxes/1", { unread: 1 }).success, true);
  const result = gameStore.flushTableAsync(TABLE);
  assert.equal(result.success, true);
  assert.equal(result.rows > 0, true);
  assert.equal(entry(`gameStore.flushTable:${TABLE}`)?.calls, 1);
});

test("a synchronous flush is counted once, under its own label", () => {
  gameStore.ensureTable(TABLE);
  mainThreadBlockLedger._testing.reset();
  assert.equal(gameStore.write(TABLE, "/mailboxes/2", { unread: 2 }).success, true);
  gameStore.flushTableSync(TABLE);
  assert.equal(entry(`gameStore.flushTableSync:${TABLE}`)?.calls, 1);
  assert.equal(entry(`gameStore.flushTable:${TABLE}`), undefined, "the nested flush is the sync call's time");
  assert.equal(mainThreadBlockLedger._testing.getDepth(), 0);
});

test("a clean table records nothing", () => {
  gameStore.ensureTable(TABLE);
  gameStore.flushTableSync(TABLE);
  mainThreadBlockLedger._testing.reset();
  gameStore.flushTableAsync(TABLE);
  assert.equal(mainThreadBlockLedger.summarize().cumulativeCalls, 0);
});

// b26 (RUN 2 follow-up 2): async handoff flushes name their caller like sync ones, so a run shows
// which caller made a long gameStore.flushTable turn instead of relying on elimination.
test("a slow handoff flush names its caller site, marked async", () => {
  gameStore.ensureTable(TABLE);
  mainThreadBlockLedger._testing.reset();
  mainThreadBlockLedger._testing.setCallerSiteMinMs(0);
  try {
    mainThreadBlockLedger.takeTelemetryWindow();
    assert.equal(gameStore.write(TABLE, "/mailboxes/3", { unread: 3 }).success, true);
    (function cargoDebitFenceForTest() { gameStore.flushTableAsync(TABLE, { queue: true }); })();
    const callers = mainThreadBlockLedger.takeTelemetryWindow().syncCallers || [];
    const row = callers.find(caller => caller.table === TABLE && String(caller.site).startsWith("async "));
    assert.ok(row, JSON.stringify(callers));
    assert.match(row.site, /gameStoreFlushBlockLedger\.test\.js/);
  } finally {
    mainThreadBlockLedger._testing.setCallerSiteMinMs();
  }
});
