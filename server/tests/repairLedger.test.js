"use strict";

// The repair tally.
//
// `assistanceModuleRuntime` has always returned the applied repair amount and
// nothing has ever read it, so "did a rep land" was unanswerable off a log even
// with the assistance lane visibly burning 0.9-3.3 ms/tick. This is where the
// number goes now, and the fleet telemetry drains it once per fleet per line.
//
// What has to hold:
//
//   a cycle is counted whatever it healed, and the amounts add up
//   draining reports since the LAST drain, never since the fight started
//   draining one fleet's logi leaves everyone else's tally alone
//   a repairer nobody drains ages out instead of growing the map for ever
//   nothing here throws, whatever it is handed

require("./helpers/testEnv")();

const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("path");

const repoRoot = path.join(__dirname, "..", "..");
const repairLedger = require(path.join(repoRoot, "server/src/space/combat/repairLedger"));

function ledgerWith(options = {}) {
  return repairLedger.createRepairLedger(options);
}

test("repairs from one hull add up, and every cycle is counted", () => {
  const ledger = ledgerWith();
  ledger.noteRepair({ sourceEntityID: 10, targetEntityID: 99, amount: 120.4, nowMs: 1_000 });
  ledger.noteRepair({ sourceEntityID: 10, targetEntityID: 99, amount: 80.6, nowMs: 2_000 });

  const drained = ledger.drain([10], 2_000);
  assert.equal(Math.round(drained.amount), 201);
  assert.equal(drained.cycles, 2);
  assert.equal(drained.reppers, 1);
  assert.deepEqual(drained.targetEntityIDs, [99]);
});

test("a cycle that healed nothing is still a cycle", () => {
  // A repairer running on a target already at full is the lane doing work and
  // nothing coming of it -- a distinction worth keeping, because it is exactly
  // the case that reads as "the logi are idle" when it is not.
  const ledger = ledgerWith();
  ledger.noteRepair({ sourceEntityID: 10, targetEntityID: 99, amount: 0, nowMs: 1_000 });

  const drained = ledger.drain([10], 1_000);
  assert.equal(drained.amount, 0);
  assert.equal(drained.cycles, 1);
});

test("draining reports since the last drain, not since the fight started", () => {
  const ledger = ledgerWith();
  ledger.noteRepair({ sourceEntityID: 10, targetEntityID: 99, amount: 100, nowMs: 1_000 });
  assert.equal(ledger.drain([10], 1_000).amount, 100);
  // Nothing has repaired since; the second line must say zero rather than
  // repeating the first line's total.
  assert.equal(ledger.drain([10], 2_000).amount, 0);

  ledger.noteRepair({ sourceEntityID: 10, targetEntityID: 99, amount: 40, nowMs: 3_000 });
  assert.equal(ledger.drain([10], 3_000).amount, 40);
});

test("draining one fleet's logi leaves every other repairer alone", () => {
  const ledger = ledgerWith();
  ledger.noteRepair({ sourceEntityID: 10, targetEntityID: 99, amount: 100, nowMs: 1_000 });
  ledger.noteRepair({ sourceEntityID: 20, targetEntityID: 99, amount: 55, nowMs: 1_000 });

  assert.equal(ledger.drain([10], 1_000).amount, 100);
  assert.equal(ledger.drain([20], 1_000).amount, 55);
});

test("several repairers on one fleet are summed and counted as hulls", () => {
  const ledger = ledgerWith();
  ledger.noteRepair({ sourceEntityID: 10, targetEntityID: 98, amount: 100, nowMs: 1_000 });
  ledger.noteRepair({ sourceEntityID: 11, targetEntityID: 99, amount: 200, nowMs: 1_000 });
  ledger.noteRepair({ sourceEntityID: 12, targetEntityID: 99, amount: 300, nowMs: 1_000 });

  const drained = ledger.drain([10, 11, 12], 1_000);
  assert.equal(drained.amount, 600);
  assert.equal(drained.cycles, 3);
  assert.equal(drained.reppers, 3);
  assert.deepEqual(drained.targetEntityIDs.sort(), [98, 99]);
});

test("a hull that never repaired contributes nothing and is not a repper", () => {
  const ledger = ledgerWith();
  ledger.noteRepair({ sourceEntityID: 10, targetEntityID: 99, amount: 100, nowMs: 1_000 });

  const drained = ledger.drain([10, 11, 12], 1_000);
  assert.equal(drained.reppers, 1);
  assert.equal(drained.cycles, 1);
});

test("a repairer nobody drains ages out instead of growing the map for ever", () => {
  // The map is bounded by pruning on write, not by a timer: this module holds
  // no process open and installs nothing.
  const ledger = ledgerWith({ staleMs: 1_000 });
  ledger.noteRepair({ sourceEntityID: 10, targetEntityID: 99, amount: 100, nowMs: 1_000 });
  assert.equal(ledger.sourceCount(), 1);

  // A drain for somebody else, well past the stale window, sweeps it.
  ledger.drain([20], 9_000);
  assert.equal(ledger.sourceCount(), 0);
});

test("a source with no usable entity ID is refused rather than tallied", () => {
  const ledger = ledgerWith();
  assert.equal(ledger.noteRepair({ sourceEntityID: 0, amount: 100, nowMs: 1_000 }), false);
  assert.equal(ledger.noteRepair({ amount: 100, nowMs: 1_000 }), false);
  assert.equal(ledger.sourceCount(), 0);
});

test("negative and nonsense amounts never reduce a tally", () => {
  const ledger = ledgerWith();
  ledger.noteRepair({ sourceEntityID: 10, targetEntityID: 99, amount: 100, nowMs: 1_000 });
  ledger.noteRepair({ sourceEntityID: 10, targetEntityID: 99, amount: -500, nowMs: 1_000 });
  ledger.noteRepair({ sourceEntityID: 10, targetEntityID: 99, amount: "nope", nowMs: 1_000 });

  const drained = ledger.drain([10], 1_000);
  assert.equal(drained.amount, 100);
  assert.equal(drained.cycles, 3);
});

test("the module-level helpers never throw, whatever they are handed", () => {
  // They sit on the module cycle path, where a throw would undo a repair that
  // has already been applied.
  assert.doesNotThrow(() => repairLedger.noteRepair(undefined));
  assert.doesNotThrow(() => repairLedger.noteRepair(null));
  assert.doesNotThrow(() => repairLedger.drainRepairs(undefined, 0));
  assert.doesNotThrow(() => repairLedger.drainRepairs("nope", 0));

  const drained = repairLedger.drainRepairs(null, 0);
  assert.equal(drained.amount, 0);
  assert.equal(drained.cycles, 0);
});

test("reset drops every tally", () => {
  const ledger = ledgerWith();
  ledger.noteRepair({ sourceEntityID: 10, targetEntityID: 99, amount: 100, nowMs: 1_000 });
  ledger.reset();
  assert.equal(ledger.sourceCount(), 0);
  assert.equal(ledger.drain([10], 1_000).amount, 0);
});
