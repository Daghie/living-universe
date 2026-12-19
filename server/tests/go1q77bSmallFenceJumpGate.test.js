"use strict";

// F3 W2 (go1q 77b, 7 Dec 2026; Opus review C2 + R9): the MAIN thread's exact 'jumpable' decision, unit-tested. The worker only
// honours the flag (go1q77bSmallFenceJump.test.js proves the jump and the worker's own guards); this file proves the flag is set
// for the three player-mining callers ONLY, under the size/row-scope caps, and never while a player-cycle batch is still pending.
//
// RED on an earlier dev build: the decision does not exist (store._smallJumpableForTests undefined).
require("./helpers/testEnv")();

const test = require("node:test");
const assert = require("node:assert/strict");

const store = require("../src/gameStore");
const persistenceWorker = require("../src/gameStore/persistenceWorker");

const row = (key, bytes = 10) => [key, JSON.stringify({ pad: "x".repeat(bytes) })];
const gate = (table, caller, upserts, deletes = [], scoped = false) =>
  store._smallJumpableForTests(table, caller, upserts, deletes, scoped);

test("C2: caller allowlist + 1:1 caller->table mapping (player-only miningCargoCommits, row-scoped depletion, items grant)", () => {
  assert.equal(gate("miningCargoCommits", "mining.cargoCommit", [row("a")]), true, "the player intent/completed fence");
  assert.equal(gate("miningRuntimeState", "mining.cargoDepletion", [row("a")], [], true), true, "the row-scoped depletion fence");
  assert.equal(gate("items", "mining.itemsGrant", [row("a")]), true, "the player grant's items fence");
  // never by table alone: a caller name marks its own table only
  assert.equal(gate("items", "mining.cargoCommit", [row("a")]), false);
  assert.equal(gate("miningCargoCommits", "mining.itemsGrant", [row("a")]), false);
  assert.equal(gate("miningCargoCommits", undefined, [row("a")]), false, "an untagged fence is not jumpable");
  // C2 player-only: the NPC/corp/paid commit path is a different caller and is never marked
  assert.equal(gate("miningCargoCommits", "mining.cargoCommitNpc", [row("a")]), false, "non-player commit stays FIFO");
  // R3 (Opus): not allowlisted at all
  assert.equal(gate("dungeonRuntimeState", "mining.cargoCommit", [row("a")]), false);
  assert.equal(gate("items", "stock.grant", [row("a")]), false);
  assert.equal(gate("npcRuntimeState", "mining.cargoCommit", [row("a")]), false);
});

test("C2 size/row-scope caps: <= 2 rows and <= 64 KB, and the depletion must be the ROW-SCOPED batch", () => {
  assert.equal(gate("miningCargoCommits", "mining.cargoCommit", [row("a"), row("b")]), true, "two rows are allowed");
  assert.equal(gate("miningCargoCommits", "mining.cargoCommit", [row("a"), row("b"), row("c")]), false, "three rows wait");
  assert.equal(gate("miningCargoCommits", "mining.cargoCommit", [row("a"), row("b")], ["del"]), false, "2 upserts + 1 delete = 3 rows");
  assert.equal(gate("miningCargoCommits", "mining.cargoCommit", [row("a", 60000)]), true, "one ~60 KB row");
  assert.equal(gate("miningCargoCommits", "mining.cargoCommit", [row("a", 70000)]), false, "a row over 64 KB waits");
  assert.equal(gate("miningCargoCommits", "mining.cargoCommit", []), false, "an empty batch is not a fence");
  assert.equal(gate("miningRuntimeState", "mining.cargoDepletion", [row("a")], [], false), false,
    "the depletion fence is jumpable only while it is the row-scoped one (the drift fallback flushes the whole table)");
});

test("R9: no player-cycle batch may still be pending - the completed write cannot pass its own depletion/grant/intent", () => {
  // The primitive the gate calls, on the real controller module. A pending batch of ANY of the three tables clears the flag
  // (the completed write must never outrun an unacknowledged intent/grant/depletion of its own cycle).
  assert.equal(typeof persistenceWorker.hasPendingDirectOn, "function", "the pending-batch primitive exists");
  const original = persistenceWorker.hasPendingDirectOn;
  persistenceWorker.hasPendingDirectOn = () => true;
  try {
    assert.equal(gate("miningCargoCommits", "mining.cargoCommit", [row("a")]), false,
      "a completed miningCargoCommits write with a pending depletion batch is NOT marked (R9)");
    assert.equal(gate("miningRuntimeState", "mining.cargoDepletion", [row("a")], [], true), false,
      "and no fence of the cycle is marked while one of its tables is pending");
  } finally {
    persistenceWorker.hasPendingDirectOn = original;
  }
  // With nothing pending the same fences are eligible again - the blocking above came from the pending check, not the caps.
  assert.equal(gate("miningCargoCommits", "mining.cargoCommit", [row("a")]), true);
  assert.equal(persistenceWorker.hasPendingDirectOn(new Set(["miningCargoCommits", "miningRuntimeState", "items"])), false,
    "a fresh store has no pending player-cycle batch");
});
