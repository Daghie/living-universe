"use strict";

// go1q 77 F1 (6 Dec 2026, owner report 10:32 ): a mining cargo intent whose synchronous
// flush hits the 5 s fence deadline is NOT lost. The intent stays in the journal and the next
// commit's reconcileActor settles it exactly once -- the ore is one cycle late, never gone.
//
// Before this, miningCargoCommits.write reverted the intent in memory when the flush timed out
// although the batch was still queued and could commit later; the queue's yield simply stayed
// in the rock and the client was told the hold was full. Row 1 below is red on d9eb9bcab
// (intent gone, hold never credited); row 2 is the crash row (SIGKILL after the late commit
// still grants once); row 3 is the safety row (the kept intent is re-fenced before anything is
// granted or depleted, so a real failure grants and depletes nothing).
//
// The store is the real isolated game store: flushTableSync is the only injected seam (the same
// injection style as gasReceiptRetention.test.js). The two settlement leaves are counted stubs:
// playerMiningCargo.apply is the grant + its idempotent receipt, commitCargoDepletion is the
// rock debit -- each call is one unit of ore, so rock -q == hold +q is asserted directly.

require("./helpers/testEnv")();

const test = require("node:test");
const assert = require("node:assert/strict");

const store = require("../src/gameStore");
const commits = require("../src/services/mining/miningCargoCommits");
const playerCargo = require("../src/services/mining/playerMiningCargo");
const miningRuntimeState = require("../src/services/mining/miningRuntimeState");
const { ITEM_FLAGS } = require("../src/services/inventory/itemStore");

const TABLE = "miningCargoCommits";
const SYSTEM = 30000162;
const CHARACTER = 9_000_003;
const FLAG = ITEM_FLAGS.CARGO_HOLD;

// Each row gets its own ship, rock and module: the journal keys on all three, and a row must
// never settle a neighbour's intent through the shared store.
function caseIDs(index) {
  return { ROCK: 5_000_001 + index, SHIP: 9_000_001 + index, MODULE: 9_000_002 + index * 10 };
}

function intentKey(ids) {
  return `player:${ids.SHIP}:${ids.MODULE}`;
}

function stateAt(remaining) {
  return { entityID: 5_000_001, beltID: 40_000_001, yieldTypeID: 1_230, yieldKind: "ore",
    unitVolume: 0.1, originalQuantity: 1_000, remainingQuantity: remaining };
}

function cycleInput(ids, cycleMs, remaining) {
  return {
    scene: { systemID: SYSTEM },
    entity: { itemID: ids.SHIP, transient: false },
    target: { itemID: ids.ROCK },
    state: stateAt(remaining),
    moduleID: ids.MODULE,
    cycleMs,
    transferred: 10,
    mined: 10,
    wasted: 0,
    critical: 0,
    player: { characterID: CHARACTER, flagID: FLAG },
  };
}

// The settlement leaves: one grant, one debit per settle. A receipt is recorded once per
// playerMiningCargo.apply call (the real one is an idempotent item receipt keyed the same way).
function installSettlementStubs(t) {
  const originalApply = playerCargo.apply;
  const originalDepletion = miningRuntimeState.commitCargoDepletion;
  const ledger = { hold: 0, rock: 1_000, receipts: [], debits: [] };
  playerCargo.apply = (grant) => {
    ledger.receipts.push(grant.receiptKey);
    ledger.hold += grant.quantity;
    return { success: true, data: { changes: [] } };
  };
  miningRuntimeState.commitCargoDepletion = (record, options = {}) => {
    if (options.validateOnly) return { success: true };
    ledger.debits.push(record.commandID);
    ledger.rock -= record.mined + record.wasted;
    return { success: true };
  };
  t.after(() => {
    playerCargo.apply = originalApply;
    miningRuntimeState.commitCargoDepletion = originalDepletion;
  });
  return ledger;
}

const TIMEOUT = Object.freeze({ success: false, errorMsg: "FLUSH_ERROR", flushed: false, busy: true, timedOut: true });

// Inject only the miningCargoCommits fence: `next()` returns a result to use, or undefined to
// pass through to the real store.
function injectCargoFlush(t) {
  const original = store.flushTableSync;
  const control = { next: () => undefined };
  store.flushTableSync = (table, options) => {
    if (table === TABLE) {
      const injected = control.next();
      if (injected !== undefined) return injected;
    }
    return original(table, options);
  };
  const restore = () => { store.flushTableSync = original; };
  t.after(restore);
  return { control, restore };
}

test("a timed-out intent is kept, and the next commit settles it exactly once", (t) => {
  const ids = caseIDs(1);
  const ledger = installSettlementStubs(t);
  const flush = injectCargoFlush(t);
  let timeoutBudget = 1;
  flush.control.next = () => (timeoutBudget-- > 0 ? TIMEOUT : undefined);

  const first = commits.commit(cycleInput(ids, 1_000, 1_000));
  assert.equal(first.success, false, "the cycle itself cannot claim its ore while the fence is pending");
  assert.equal(first.pending, true, "a timed-out intent is pending, not a write the caller should forget");
  assert.equal(commits.listRecords()[intentKey(ids)]?.status, "pending",
    "the intent must stay in the journal (base reverts it)");
  assert.equal(ledger.hold, 0, "nothing is granted while the intent's fence is pending");
  assert.equal(ledger.rock, 1_000, "nothing is depleted while the intent's fence is pending");

  // The next cycle's reconcileActor, before any new work.
  const settled = commits.reconcileActor(ids.SHIP);
  assert.equal(settled.success, true, JSON.stringify(settled));
  assert.equal(ledger.hold, 10, "the kept intent is credited");
  assert.equal(ledger.rock, 990, "the rock loses exactly what the hold gained");
  assert.equal(ledger.receipts.length, 1, "one receipt for the timed-out intent");
  assert.equal(ledger.debits.length, 1, "one depletion for the timed-out intent");
  assert.equal(ledger.receipts[0], `player-mining:player:${ids.SHIP}:${ids.MODULE}:1000`);

  const again = commits.reconcileActor(ids.SHIP);
  assert.equal(again.success, true, JSON.stringify(again));
  assert.equal(ledger.hold, 10, "a second reconcile grants nothing again");
  assert.equal(ledger.rock, 990, "a second reconcile depletes nothing again");

  // And the following cycle runs normally on top of the settled one.
  const second = commits.commit(cycleInput(ids, 2_000, 990));
  assert.equal(second.success, true, JSON.stringify(second));
  assert.equal(ledger.hold, 20);
  assert.equal(ledger.rock, 980);
});

test("SIGKILL after the late commit: the restart grants the kept intent once", (t) => {
  const ids = caseIDs(2);
  const ledger = installSettlementStubs(t);
  const flush = injectCargoFlush(t);
  let timeoutBudget = 1;
  flush.control.next = () => (timeoutBudget-- > 0 ? TIMEOUT : undefined);

  const first = commits.commit(cycleInput(ids, 5_000, 1_000));
  assert.equal(first.pending, true, JSON.stringify(first));
  assert.equal(ledger.hold, 0);

  // The queued batch commits late, after the fence gave up: the intent is on the disk.
  flush.restore();
  const flushed = store.flushTableSync(TABLE);
  assert.equal(flushed.success, true, JSON.stringify(flushed));
  const durable = store.readDurable(TABLE, "/");
  assert.equal(durable.success, true, JSON.stringify(durable));
  const durableRecord = durable.data[intentKey(ids)];
  assert.equal(durableRecord?.status, "pending", "the kept intent reached the disk before the crash");

  // SIGKILL: the process memory (pending indexes, the re-fence marker) is gone; only the
  // durable journal survives. A restart is a fresh module reading that journal.
  delete require.cache[require.resolve("../src/services/mining/miningCargoCommits")];
  const restarted = require("../src/services/mining/miningCargoCommits");
  const recovered = restarted.reconcile();
  assert.equal(recovered.success, true, JSON.stringify(recovered));
  assert.equal(ledger.hold, 10, "the restart credits the late intent once");
  assert.equal(ledger.rock, 990, "and depletes exactly what it credited");
  assert.equal(ledger.receipts.length, 1);
  const again = restarted.reconcile();
  assert.equal(again.success, true, JSON.stringify(again));
  assert.equal(ledger.hold, 10, "a second boot reconcile grants nothing again");
  assert.equal(ledger.rock, 990);
});

test("a kept intent whose fence then really fails grants and depletes nothing", (t) => {
  const ids = caseIDs(3);
  const ledger = installSettlementStubs(t);
  const flush = injectCargoFlush(t);
  let calls = 0;
  flush.control.next = () => {
    calls += 1;
    if (calls === 1) return TIMEOUT;
    // The queued batch failed for real (not busy, not retryable): the intent is not durable.
    return { success: false, errorMsg: "FLUSH_ERROR", flushed: false, busy: false };
  };

  const first = commits.commit(cycleInput(ids, 7_000, 1_000));
  assert.equal(first.pending, true, JSON.stringify(first));
  const settled = commits.reconcileActor(ids.SHIP);
  assert.equal(settled.success, false, "an intent that cannot be re-fenced must not settle");
  assert.equal(ledger.hold, 0, "no grant without the intent's fence");
  assert.equal(ledger.rock, 1_000, "no debit without the intent's fence");
  assert.equal(ledger.receipts.length, 0);
  assert.equal(ledger.debits.length, 0);
});

test("a failed re-fence keeps the intent fenced: no grant until a fence of it succeeds", (t) => {
  const ids = caseIDs(5);
  const ledger = installSettlementStubs(t);
  const flush = injectCargoFlush(t);
  const attempts = [];
  flush.control.next = () => {
    attempts.push(attempts.length + 1);
    if (attempts.length === 1) return TIMEOUT;
    // The first re-fence fails for real (the same stall class: FLUSH_ERROR, not a timeout).
    if (attempts.length === 2) return { success: false, errorMsg: "FLUSH_ERROR", flushed: false, busy: true };
    // The second re-fence times out again.
    if (attempts.length === 3) return TIMEOUT;
    return undefined; // later fences run for real and succeed
  };

  const first = commits.commit(cycleInput(ids, 11_000, 1_000));
  assert.equal(first.pending, true, JSON.stringify(first));
  const refused = commits.reconcileActor(ids.SHIP);
  assert.equal(refused.success, false, JSON.stringify(refused));
  assert.equal(refused.errorMsg, "FLUSH_ERROR");
  assert.equal(ledger.hold, 0, "a failed re-fence may not grant");
  assert.equal(ledger.rock, 1_000, "a failed re-fence may not deplete");

  // The marker must survive the failed re-fence: the next settle has to FENCE again before it may
  // grant. On e6da3a9eb the marker is dropped here, so this settle grants with no fence attempt.
  const again = commits.reconcileActor(ids.SHIP);
  assert.equal(ledger.hold, 0, "a timed-out re-fence may not grant either");
  assert.equal(ledger.rock, 1_000, "a timed-out re-fence may not deplete either");
  assert.equal(again.success, false, JSON.stringify(again));

  const settled = commits.reconcileActor(ids.SHIP);
  assert.equal(settled.success, true, JSON.stringify(settled));
  assert.equal(attempts.length, 5, `every settle re-fences before it may grant: ${attempts}`);
  assert.equal(ledger.hold, 10);
  assert.equal(ledger.rock, 990);
  const againAfter = commits.reconcileActor(ids.SHIP);
  assert.equal(againAfter.success, true, JSON.stringify(againAfter));
  assert.equal(ledger.hold, 10, "the settled intent is not granted twice");
});

test("a real (non-timeout) failure still reverts the new intent, as before", (t) => {
  const ids = caseIDs(4);
  const ledger = installSettlementStubs(t);
  const flush = injectCargoFlush(t);
  flush.control.next = () => ({ success: false, errorMsg: "TABLE_FLUSH_HELD", flushed: false });

  const result = commits.commit(cycleInput(ids, 9_000, 1_000));
  assert.equal(result.success, false);
  assert.equal(result.pending, undefined, "a known failure is not pending");
  assert.equal(commits.listRecords()[intentKey(ids)], undefined, "a known failure drops its intent");
  assert.equal(ledger.hold, 0);
  assert.equal(ledger.rock, 1_000);
});
