"use strict";

// b31 save-fence P3b core, layer 1 (R18 B1/B3/B5): the owed mark and the rule for who may act while it is owed.
// Pure module; the real checkpoint-budget ticket fairness is the admission rule (R18: reuse, not a fixed threshold).

require("./helpers/testEnv")();
const test = require("node:test");
const assert = require("node:assert/strict");

const { createCheckpointBudget } = require("../src/space/npc/ambientTraffic/livingRetirementRuntime");
const persistence = require("../src/_secondary/persistencePending");

let api = null;
try { api = require("../src/_secondary/stockOwedMark"); } catch (_error) { /* module missing = RED by the assert below */ }
const need = () => { assert.ok(api && typeof api.createStockOwedMark === "function", "src/_secondary/stockOwedMark.js exists"); return api.createStockOwedMark; };

function fixture(options = {}) {
  const state = { epoch: 5, now: 1000, warns: [] };
  const budget = options.budget === false ? null : createCheckpointBudget({ persist: () => true, log: null });
  const mark = need()({ getEpoch: () => state.epoch, nowMs: () => state.now, budget,
    log: { warn: line => state.warns.push(line) }, ...options.mark });
  return { state, mark, budget };
}
const pendingAt = epoch => ({ pending: true, table: "livingCorporationStock", epoch });

test("B3: no staged fence, no mark; a durable staged answer leaves no mark either", () => {
  const f = fixture();
  assert.equal(f.mark.stage({ success: true }), false);
  assert.equal(f.mark.stage(undefined), false);
  assert.equal(f.mark.owed(), null);
  assert.equal(f.mark.check("stock.faction", 1000).outcome, "ok");
});

test("B1: a pending mark refuses (retryable, nothing staged) until the journal epoch passes it, then clears", () => {
  const f = fixture({ budget: false });
  f.mark.stage(pendingAt(5), 1000);
  const refused = f.mark.check("stock.faction", 1100);
  assert.equal(refused.outcome, "refuse");
  assert.equal(persistence.isRefused(refused.error), true, "D-1: the refusal has its own code");
  f.state.epoch = 5;
  assert.equal(f.mark.check("stock.faction", 1200).outcome, "refuse", "same epoch = not durable");
  f.state.epoch = 6;
  assert.equal(f.mark.check("stock.faction", 1300).outcome, "ok");
  assert.equal(f.mark.owed(), null);
});

test("B3: later ops stack - epoch is the newest mark, sinceMs stays the oldest op", () => {
  const f = fixture({ budget: false });
  f.mark.stage(pendingAt(5), 1000);
  f.mark.stage(pendingAt(8), 2000);
  f.mark.stage(pendingAt(7), 3000);
  assert.deepEqual(f.mark.owed(), { epoch: 8, sinceMs: 1000 });
  f.state.epoch = 8;
  assert.equal(f.mark.check("stock.faction", 3100).outcome, "refuse", "epoch must PASS the newest mark");
  f.state.epoch = 9;
  assert.equal(f.mark.check("stock.faction", 3200).outcome, "ok");
});

test("B1: a failed batch never reads durable; the age cap drops the mark, answers sync and warns ONCE per episode", () => {
  const f = fixture({ budget: false, mark: { maxAgeMs: 15000 } });
  f.mark.stage(pendingAt(5), 1000);
  assert.equal(f.mark.check("stock.faction", 15999).outcome, "refuse");
  assert.equal(f.mark.check("stock.faction", 16000).outcome, "refuse", "exactly maxAgeMs old is not yet stuck (strictly older)");
  const stuck = f.mark.check("stock.faction", 16001);
  assert.equal(stuck.outcome, "sync");
  assert.equal(stuck.reason, "owed-too-long");
  assert.equal(f.mark.owed(), null, "the mark is dropped: the caller fences synchronously now");
  assert.equal(f.state.warns.length, 1);
  f.mark.stage(pendingAt(6), 20000);
  assert.equal(f.mark.check("stock.faction", 40000).outcome, "sync");
  assert.equal(f.state.warns.length, 1, "a second stuck mark in the same episode does not WARN again until one clears");
});

test("B1: the age cap is a SETTING (maxAgeMs option), not a literal", () => {
  const f = fixture({ budget: false, mark: { maxAgeMs: 500 } });
  f.mark.stage(pendingAt(5), 1000);
  assert.equal(f.mark.check("stock.faction", 1400).outcome, "refuse");
  assert.equal(f.mark.check("stock.faction", 1600).outcome, "sync");
});

test("B3 fairness: callers always last in tick order are admitted (ticket redemption) - no caller type is refused for ever", () => {
  const f = fixture();
  f.mark.stage(pendingAt(5), 1000);
  const types = ["stock.deployment", "stock.faction", "stock.planetary"];
  const admitted = { "stock.deployment": 0, "stock.faction": 0, "stock.planetary": 0 };
  const firstAdmit = {};
  for (let tick = 1; tick <= 6; tick += 1) {
    const at = 1000 + tick * 250;
    f.budget.beginTick(at);
    for (const type of types) {
      if (f.mark.check(type, at).outcome === "ok") { admitted[type] += 1; firstAdmit[type] ??= tick; }
    }
    f.budget.endTick();
  }
  for (const type of types) assert.ok(admitted[type] > 0, `${type} admitted at least once in 6 ticks (${JSON.stringify(admitted)})`);
  assert.ok(firstAdmit["stock.planetary"] <= 3, `the always-last caller is admitted within 3 ticks (tick ${firstAdmit["stock.planetary"]})`);
});

test("B5: disabled (rollback switch) never stages - callers keep fencing synchronously", () => {
  const f = fixture({ mark: { enabled: false } });
  assert.equal(f.mark.stage(pendingAt(5), 1000), false);
  assert.equal(f.mark.owed(), null);
  assert.equal(f.mark.check("stock.faction", 1100).outcome, "ok");
});

test("B5: drop() at shutdown reports whether a fence was owed and clears the mark", () => {
  const f = fixture({ budget: false });
  assert.equal(f.mark.drop(), false);
  f.mark.stage(pendingAt(5), 1000);
  assert.equal(f.mark.drop(), true);
  assert.equal(f.mark.owed(), null);
  assert.equal(f.mark.check("stock.faction", 1100).outcome, "ok");
});

test("L2-1: a reader check (stack:false) is refused while owed even with a budget and takes no token or ticket", () => {
  const f = fixture();
  f.mark.stage(pendingAt(5), 1000);
  f.budget.beginTick(1100);
  const reader = f.mark.check("stock.reader", 1100, { stack: false });
  assert.equal(reader.outcome, "refuse");
  assert.equal(f.budget.ticketCount(), 0);
  assert.equal(f.mark.check("stock.faction", 1100).outcome, "ok", "the stacking op still gets the token after the reader");
  f.budget.endTick();
  f.state.epoch = 6;
  assert.equal(f.mark.check("stock.reader", 1200, { stack: false }).outcome, "ok", "durable -> a reader passes");
});
