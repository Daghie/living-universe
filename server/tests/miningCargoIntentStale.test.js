"use strict";

// go1q 77 HOLE 2 (RV 6 Dec 2026, probe 2): a kept cargo intent names the rock row it was written
// against (previousState). Another writer can move that row between cycles (a reset, a rebase or a
// batch writer, e.g. dungeonUniverseSiteService/homefrontWorld). e6da3a9eb granted FIRST and only
// then failed the debit MINING_RESOURCE_COMMIT_STALE: hold +10, rock unchanged, one receipt, and the
// stale pending intent refused every later commit of that ship at reconcileActor.
//
// The rows below drive the real commitCargoDepletion against a real miningRuntimeState row:
//   row 1 (red on e6da3a9eb): a moved row -> the kept intent is DROPPED with no grant, no debit and
//         one WARN, and the ship's next cycle commits normally;
//   row 2 (control): an unchanged row -> the kept intent debits the real row and grants exactly once.

require("./helpers/testEnv")();

const test = require("node:test");
const assert = require("node:assert/strict");

const store = require("../src/gameStore");
const commits = require("../src/services/mining/miningCargoCommits");
const playerCargo = require("../src/services/mining/playerMiningCargo");
const miningRuntimeState = require("../src/services/mining/miningRuntimeState");
const logger = require("../src/utils/logger");
const { createTableRepository } = require("../src/gameStore/tableRepository");
const { ITEM_FLAGS } = require("../src/services/inventory/itemStore");

const TABLE = "miningCargoCommits";
const SYSTEM = 30000162;
const CHARACTER = 9_000_003;
const FLAG = ITEM_FLAGS.CARGO_HOLD;

function caseIDs(index) {
  return { ROCK: 6_000_001 + index, SHIP: 9_400_001 + index, MODULE: 9_400_002 + index * 10 };
}
function intentKey(ids) { return `player:${ids.SHIP}:${ids.MODULE}`; }
function stateAt(remaining) {
  return { entityID: 5_000_001, beltID: 40_000_001, yieldTypeID: 1_230, yieldKind: "ore",
    unitVolume: 0.1, originalQuantity: 1_000, remainingQuantity: remaining, lastCargoCommit: null };
}
function rockRow(rockID, remaining) {
  return { entityID: rockID, beltID: 40_000_001, yieldTypeID: 1_230, yieldKind: "ore",
    unitVolume: 0.1, originalQuantity: 1_000, remainingQuantity: remaining, lastCargoCommit: null };
}
function cycleInput(ids, cycleMs, remaining) {
  return { scene: { systemID: SYSTEM }, entity: { itemID: ids.SHIP, transient: false },
    target: { itemID: ids.ROCK }, state: stateAt(remaining), moduleID: ids.MODULE, cycleMs,
    transferred: 10, mined: 10, wasted: 0, critical: 0,
    player: { characterID: CHARACTER, flagID: FLAG } };
}

// The grant keeps the real receipt-idempotency shape (one grant per receiptKey); the depletion is
// the REAL commitCargoDepletion against a real miningRuntimeState row, so the stale check bites.
function installStubs(t) {
  const originalApply = playerCargo.apply;
  const ledger = { hold: 0, receipts: new Set(), grants: 0 };
  playerCargo.apply = (grant) => {
    if (ledger.receipts.has(grant.receiptKey)) return { success: true, data: { changes: [] } };
    ledger.receipts.add(grant.receiptKey);
    ledger.grants += 1;
    ledger.hold += grant.quantity;
    return { success: true, data: { changes: [] } };
  };
  t.after(() => { playerCargo.apply = originalApply; });
  return ledger;
}

const TIMEOUT = Object.freeze({ success: false, errorMsg: "FLUSH_ERROR", flushed: false, busy: true, timedOut: true });
function injectCargoFlush(t, plan) {
  const original = store.flushTableSync;
  let call = 0;
  store.flushTableSync = (table, options) => {
    if (table !== TABLE) return original(table, options);
    call += 1;
    const injected = plan(call);
    return injected !== undefined ? injected : original(table, options);
  };
  t.after(() => { store.flushTableSync = original; });
}

const repo = () => createTableRepository("service:mining");
function writeRockRow(rockID, remaining) {
  const repository = repo();
  repository.ensureTable("miningRuntimeState");
  const key = `/systems/${SYSTEM}/entities/${rockID}`;
  assert.equal(repository.write("miningRuntimeState", key, rockRow(rockID, remaining)).success, true);
  assert.equal(repository.flushTableSync("miningRuntimeState", { caller: "go1q77.stale" }).success, true);
}
function readRockRow(rockID) {
  const result = repo().read("miningRuntimeState", `/systems/${SYSTEM}/entities/${rockID}`);
  return result.success ? result.data : null;
}

test("a kept intent whose rock row moved is dropped: no grant, no debit, one WARN, later commits proceed", (t) => {
  const ids = caseIDs(1);
  const ledger = installStubs(t);
  const warnings = [];
  t.mock.method(logger, "warn", (line) => { warnings.push(String(line)); });
  injectCargoFlush(t, (call) => (call === 1 ? TIMEOUT : undefined));

  const first = commits.commit(cycleInput(ids, 1_000, 1_000));
  assert.equal(first.pending, true, JSON.stringify(first));
  // Between cycles the rock's runtime row is rewritten by another writer (reset / rebase / batch).
  writeRockRow(ids.ROCK, 900);

  const settled = commits.reconcileActor(ids.SHIP);
  assert.equal(settled.success, true, "a stale kept intent must be dropped, not refuse every later commit");
  assert.equal(ledger.hold, 0, "a stale intent grants no ore");
  assert.equal(ledger.grants, 0, "playerMiningCargo.apply must not be reached for a stale intent");
  assert.equal(ledger.receipts.size, 0, "a stale intent owes no receipt");
  assert.equal(readRockRow(ids.ROCK)?.remainingQuantity, 900, "a stale intent debits no rock");
  assert.equal(commits.listRecords()[intentKey(ids)]?.status, "cancelled", "the intent is dropped (cancelled), not left pending");
  assert.equal(warnings.filter((line) => /stale cargo intent/i.test(line)).length, 1,
    `one WARN names the dropped intent, saw: ${warnings.join(" | ")}`);

  // The same ship can commit its next cycle: reconcileActor no longer refuses it.
  const next = commits.commit(cycleInput(ids, 2_000, 900));
  assert.equal(next.success, true, JSON.stringify(next));
  assert.equal(ledger.hold, 10);
  assert.equal(readRockRow(ids.ROCK)?.remainingQuantity, 890, "the new cycle's own debit lands");
  assert.equal(ledger.grants, 1);
});

test("CONTROL: an unchanged rock lets the kept intent debit its row and grant exactly once", (t) => {
  const ids = caseIDs(2);
  const ledger = installStubs(t);
  injectCargoFlush(t, (call) => (call === 1 ? TIMEOUT : undefined));

  const first = commits.commit(cycleInput(ids, 3_000, 1_000));
  assert.equal(first.pending, true, JSON.stringify(first));
  const settled = commits.reconcileActor(ids.SHIP);
  assert.equal(settled.success, true, JSON.stringify(settled));
  assert.equal(ledger.hold, 10);
  assert.equal(ledger.grants, 1);
  assert.equal(readRockRow(ids.ROCK)?.remainingQuantity, 990, "the real rock row lost exactly the granted quantity");
  const again = commits.reconcileActor(ids.SHIP);
  assert.equal(again.success, true, JSON.stringify(again));
  assert.equal(ledger.hold, 10, "no second grant");
  assert.equal(readRockRow(ids.ROCK)?.remainingQuantity, 990, "no second debit");
});
