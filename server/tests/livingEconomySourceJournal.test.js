"use strict";

require(require("path").join(__dirname, "helpers/isolatedGameStore"));

const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");

const repoRoot = path.join(__dirname, "..", "..");
const database = require(path.join(repoRoot, "server/src/gameStore"));
const economyState = require(path.join(
  repoRoot,
  "server/src/space/npc/ambientTraffic/livingEconomyState",
));
const economyRuntimeModule = require(path.join(
  repoRoot,
  "server/src/space/npc/ambientTraffic/livingEconomyRuntime",
));

const TABLE_NAME = "livingEconomyEventJournal";

function event(number, occurredAtMs = 1_000 + number) {
  return {
    eventID: `LEE-${String(number).padStart(8, "0")}`,
    kind: "test_event",
    occurredAtMs,
    marker: number,
  };
}

test("source-journal replacement durably removes split rows outside the replacement", () => {
  assert.equal(economyState.replaceSourceJournal({
    createdAtMs: 900,
    nextEventNumber: 4,
    events: [event(1), event(2), event(3)],
  }, { durable: true, nowMs: 2_000 }).success, true);

  assert.equal(economyState.replaceSourceJournal({
    createdAtMs: 900,
    nextEventNumber: 5,
    events: [event(4)],
  }, { durable: true, nowMs: 3_000 }).success, true);

  const persisted = database.readPersisted(TABLE_NAME, "/eventsByID");
  assert.equal(persisted.success, true);
  assert.deepEqual(Object.keys(persisted.data), ["LEE-00000004"]);
  // `repaired: false` is part of the answer, not noise: it is what tells the
  // caller its counter needs no write-back, and a replacement that left it true
  // would rewrite the journal on every boot.
  assert.deepEqual(economyState.readSourceJournal({ strict: true }), {
    exists: true,
    repaired: false,
    sourceEpochMs: 900,
    nextEventNumber: 5,
    events: [event(4)],
  });
});

test("a rekey is durable and the source journal overrides a stale split-state ring", () => {
  assert.equal(economyState.replaceSourceJournal({
    createdAtMs: 900,
    nextEventNumber: 5,
    events: [event(4)],
  }, { durable: true, nowMs: 3_500 }).success, true);
  const runtime = economyRuntimeModule.createLivingEconomyRuntime({
    stateStore: economyState,
    config: { xEveEnabled: true },
  });
  const state = economyState.buildDefaultState();
  state.createdAtMs = 900;
  state.nextEventNumber = 5;
  state.events = [event(4)];
  runtime._testing.setRuntimeStateForTest(state, 900);

  const rekeyed = runtime.rekeySourceJournalEvents({
    "LEE-00000004": "LEE-00000113",
  }, {
    sourceEpochMs: 900,
    nowMs: 4_000,
  });
  assert.equal(rekeyed.success, true);
  assert.equal(rekeyed.nextEventNumber, 114);
  assert.deepEqual(
    economyState.readSourceJournal({ strict: true }).events.map((row) => row.eventID),
    ["LEE-00000113"],
  );

  const staleState = economyState.buildDefaultState();
  staleState.createdAtMs = 900;
  staleState.nextEventNumber = 5;
  staleState.events = [event(4)];
  runtime._testing.setRuntimeStateForTest(staleState, 900);
  const reconciled = runtime._testing.reconcileSourceJournal(5_000);
  assert.equal(reconciled.success, true);
  assert.equal(reconciled.authoritative, true);
  assert.equal(staleState.nextEventNumber, 114);
  assert.deepEqual(
    staleState.events.map((row) => row.eventID),
    ["LEE-00000113"],
  );
});

test.after(() => {
  database._closeSqliteForTests();
});
