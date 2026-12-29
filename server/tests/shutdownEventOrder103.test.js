"use strict";

// A stop with the X-Eve event ledger (xEveRuntime) and the economy's source journal both unsaved must
// write the journal first. With the ledger first, its prerequisite handed the journal to the save thread
// and answered "pending": the stop logged [ERR] and the update tool takes a good first start back.
// Real store, real bridge, real kernel, in the suite's scratch store.
require("./helpers/testEnv")({ persistenceDirect: true, durableFenceQueue: true, xEve: true });

const test = require("node:test");
const assert = require("node:assert/strict");

const log = require("../src/utils/logger");
const database = require("../src/gameStore");
const journal = require("../src/space/npc/ambientTraffic/livingEconomyState");
const xEveRuntime = require("../src/services/xEve/xEveRuntime");
const { getDefaultStateStore } = require("../src/services/xEve/xEveState");
const bridge = require("../src/services/xEve/xEveEventBridge");

const LEDGER = "xEveRuntime", JOURNAL = "livingEconomyEventJournal", NOW = Date.now();

test("a stop with the ledger and the journal unsaved writes the journal first and logs no [ERR]", (t) => {
  assert.equal(journal.replaceSourceJournal({ createdAtMs: NOW, nextEventNumber: 1, events: [] },
    { durable: true, nowMs: NOW }).success, true);
  assert.equal(xEveRuntime.start({ force: true }).success, true);
  t.after(() => xEveRuntime.stop());
  assert.equal(database.flushAllSync().success, true);

  // The ledger is written first, so it stands first in the stop's list.
  const state = getDefaultStateStore();
  state.saveReceipt({ operationID: "flush-order-103", recordedAtMs: NOW, amountCents: 1 });
  const event = { eventID: "LEE-00000001", kind: "output", occurredAtMs: NOW, quantity: 3 };
  assert.equal(journal.appendSourceEvent(event, { sourceEpochMs: NOW, nextEventNumber: 2, nowMs: NOW }).success, true);
  const published = bridge.publishLivingUniverseEvent(event, { sourceEpochMs: NOW, nowMs: NOW,
    sourceCheckpoint: () => journal.flushSourceJournalDurably({ background: true }) });
  assert.equal(published.success, true, JSON.stringify(published));
  assert.equal(database._isTableDirtyForTests(LEDGER), true, "control: the ledger is unsaved");
  assert.equal(database._isTableDirtyForTests(JOURNAL), true, "control: the journal is unsaved");
  assert.equal(bridge.getStatus({ refresh: false }).pendingSourceGenerations, 1, "control: the ledger must wait for the journal");

  const errors = [], write = log.writeServerLog;
  log.writeServerLog = (level, line, ...rest) => {
    if (level === "ERR") errors.push(line);
    return write.call(log, level, line, ...rest);
  };
  t.after(() => { log.writeServerLog = write; });
  const stop = database.flushAllSync({ retryBudgetMs: 5000 });

  assert.deepEqual(errors, [], "the stop logged [ERR]");
  assert.equal(stop.success, true, JSON.stringify(stop.results));
  const tables = stop.results.map((result) => result.table);
  assert.ok(tables.includes(JOURNAL) && tables.includes(LEDGER), tables.join(", "));
  assert.ok(tables.indexOf(JOURNAL) < tables.indexOf(LEDGER), `journal before ledger: ${tables.join(", ")}`);
  assert.equal(database._isTableDirtyForTests(LEDGER), false);
});
