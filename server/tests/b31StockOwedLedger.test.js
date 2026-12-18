"use strict";

// b31 save-fence P3b core, layer 2: the real stock ledger over a fake repo with a busy worker. boundedStage stages a class D
// op's fence and leaves the owed mark; stockOwedGate / later ops are refused (retryable, nothing staged) until the journal
// epoch passes the mark; a mark stuck past the age cap is dropped and the caller fences synchronously; the switch and
// shutdown rows. Nothing in the ledger opts in by itself (P3c).
require("./helpers/testEnv")();
const test = require("node:test");
const assert = require("node:assert/strict");

const { createCorporationStockLedger } = require("../src/space/npc/ambientTraffic/livingCorporationStock");
const persistence = require("../src/_secondary/persistencePending");

function fakeRepo() {
  const rows = new Map();
  let epoch = 0, busy = false;
  const calls = { sync: 0, async: 0 };
  return {
    calls,
    ensureTable: () => ({ success: true }),
    read: (_table, p) => rows.has(p) ? { success: true, data: rows.get(p) } : { success: false, errorMsg: "ENTRY_NOT_FOUND" },
    write: (_table, p, value) => { rows.set(p, value); return { success: true }; },
    remove: (_table, p) => { rows.delete(p); return { success: true }; },
    flushTableSync() { calls.sync += 1; epoch += 1; busy = false; return { success: true }; },
    getTableJournalEpoch: () => epoch,
    isDurableFenceQueueEnabled: () => true,
    flushTableAsync() {
      calls.async += 1;
      if (busy) return { success: true, blocked: true, flushed: false };
      epoch += 1;
      return { success: true, flushed: true, handedOff: true };
    },
    setBusy(value) { busy = value; },
    release() { busy = false; epoch += 1; },
  };
}
const quiet = { info() {}, warn() {}, error() {} };
function build(extra = {}) {
  const repo = fakeRepo();
  const clock = { now: 1000 };
  const warns = [];
  const ledger = createCorporationStockLedger({ repo, now: () => clock.now,
    logger: { ...quiet, warn: line => warns.push(line) }, ...extra });
  return { repo, ledger, clock, warns };
}
const op = (ledger, counter) => () => { counter.n += 1; ledger.fenceStock(); return 7; };

test("L2: the ledger exposes the bounded entry points and no mark at rest", () => {
  const { ledger } = build();
  for (const name of ["boundedStage", "stockOwedGate", "dropOwedMark", "stockOwedMark"]) assert.equal(typeof ledger[name], "function", name);
  assert.equal(ledger.stockOwedMark(), null);
});

test("L2: a class D op with a busy worker returns its value, leaves the mark, and readers are refused until the epoch passes it", () => {
  const { repo, ledger } = build();
  repo.setBusy(true);
  const counter = { n: 0 };
  assert.equal(ledger.boundedStage("stock.faction", op(ledger, counter)), 7, "the op returns, it is not thrown out of its caller");
  assert.ok(ledger.stockOwedMark(), "the fence is owed");
  assert.throws(() => ledger.stockOwedGate("stock.deployment"), error => persistence.isRefused(error), "a reader waits, retryable");
  repo.release();
  assert.equal(ledger.stockOwedGate("stock.deployment").outcome, "ok");
  assert.equal(ledger.stockOwedMark(), null);
});

test("L2: a second op while owed is refused BEFORE it runs (nothing staged)", () => {
  const { repo, ledger } = build();
  repo.setBusy(true);
  const counter = { n: 0 };
  ledger.boundedStage("stock.faction", op(ledger, counter));
  assert.throws(() => ledger.boundedStage("stock.faction", op(ledger, counter)), error => persistence.isRefused(error));
  assert.equal(counter.n, 1, "the refused op never ran");
});

test("L2: a mark stuck past the age cap is dropped and the reader fences synchronously (a failed batch is not read as saved)", () => {
  const { repo, ledger, clock, warns } = build({ stockOwedMaxMs: 15000 });
  repo.setBusy(true);
  ledger.boundedStage("stock.faction", op(ledger, { n: 0 }));
  clock.now += 16000;
  const before = repo.calls.sync;
  assert.equal(ledger.stockOwedGate("stock.deployment").outcome, "sync");
  assert.equal(repo.calls.sync, before + 1, "one synchronous fence");
  assert.equal(ledger.stockOwedMark(), null);
  assert.equal(warns.filter(line => /owed fence stuck/.test(line)).length, 1);
});

test("B5: stockCustodyBounded=false never stages - the op fences exactly as before and no mark exists", () => {
  const { repo, ledger } = build({ stockCustodyBounded: false });
  repo.setBusy(true);
  const before = repo.calls.sync;
  assert.equal(ledger.boundedStage("stock.faction", op(ledger, { n: 0 })), 7);
  assert.equal(repo.calls.sync, before + 1, "the op paid its own synchronous fence (a staged op pays none)");
  assert.equal(ledger.stockOwedMark(), null);
  assert.equal(ledger.stockOwedGate("stock.deployment").outcome, "ok");
});

test("B5: dropOwedMark at shutdown clears the mark and pays one synchronous fence", () => {
  const { repo, ledger } = build();
  repo.setBusy(true);
  ledger.boundedStage("stock.faction", op(ledger, { n: 0 }));
  const before = repo.calls.sync;
  ledger.dropOwedMark();
  assert.equal(ledger.stockOwedMark(), null);
  assert.equal(repo.calls.sync, before + 1);
  ledger.dropOwedMark();
  assert.equal(repo.calls.sync, before + 1, "nothing owed = no fence");
});

// Wiring rows (R19 L1-1, B5): the settings resolve in the one place, the budget is the ledger's own dedicated instance
// driven with the LU pass, and shutdown pays the owed fence.
const fs = require("node:fs");
const path = require("node:path");
const stockModule = require("../src/space/npc/ambientTraffic/livingCorporationStock");
const _testing = { ...stockModule._testing, DEFAULT_MAX_RECEIPT_ROWS: stockModule.DEFAULT_MAX_RECEIPT_ROWS };
const { createCheckpointBudget } = require("../src/space/npc/ambientTraffic/livingRetirementRuntime");

test("wiring: the two settings resolve with the receipt cap; unset config adds no keys; false and a cap are honoured", () => {
  assert.deepEqual(_testing.resolveDefaultLedgerOptions({}), { maxReceiptRows: _testing.DEFAULT_MAX_RECEIPT_ROWS });
  assert.deepEqual(_testing.resolveDefaultLedgerOptions({ livingUniverseStockOwedMaxMs: 4000, livingUniverseStockCustodyBounded: false }),
    { maxReceiptRows: _testing.DEFAULT_MAX_RECEIPT_ROWS, stockOwedMaxMs: 4000, stockCustodyBounded: false });
});

test("wiring: setStockCustodyBudget gives admission with a dedicated budget; stacked admission saves nothing", () => {
  const { repo, ledger } = build();
  let persisted = 0;
  const budget = createCheckpointBudget({ persist: () => { persisted += 1; return true; }, log: null });
  ledger.setStockCustodyBudget(budget);
  repo.setBusy(true);
  const counter = { n: 0 };
  budget.beginTick(1000);
  ledger.boundedStage("stock.faction", op(ledger, counter));
  assert.equal(ledger.boundedStage("stock.faction", op(ledger, counter)), 7, "the token holder may stack");
  assert.throws(() => ledger.boundedStage("stock.deployment", op(ledger, counter)), error => persistence.isRefused(error), "another type is refused");
  budget.endTick();
  assert.equal(repo.calls.sync, 0, "no synchronous save was paid by admission");
  assert.deepEqual(Object.keys(budget.counts()).sort(), ["stock.deployment", "stock.faction"], "only stock.* ports, on its own budget");
});

test("wiring (source pins): the runtime builds a DEDICATED no-op budget, drives it with the pass, and shutdown drops the mark", () => {
  const root = path.join(__dirname, "..", "src", "space", "npc", "ambientTraffic");
  const universe = fs.readFileSync(path.join(root, "livingUniverseRuntime.js"), "utf8");
  assert.match(universe, /const stockOwedBudget = createCheckpointBudget\(\{ persist: \(\) => true/);
  assert.match(universe, /setStockCustodyBudget\?\.\(stockOwedBudget\)/);
  for (const call of ["beginTick(nowMs)", "suspend()", "resume()", "endTick()"]) {
    assert.ok(universe.includes(`stockOwedBudget.${call}`), `stockOwedBudget.${call} is driven with the pass`);
  }
  // The shared budget's persist block (W2 turned the one-liner into a block, which made the old one-line negative pin vacuous): it never touches the owed mark.
  const block = budgetPersistBlock(universe);
  assert.ok(block && block.length > 40, "the persist block of the shared checkpoint budget was found");
  assert.equal(block.includes("stockOwed"), false, "the shared budget's persist block never drives the stock owed mark");
  const economy = fs.readFileSync(path.join(root, "livingEconomyRuntime.js"), "utf8");
  assert.match(economy, /getCorporationStockLedger\(\)\.dropOwedMark\?\.\(\)/);
  // R19 L2-5: the drop is AFTER the in-flight pulse wait and BEFORE the final checkpoint (a pulse may stage custody ops until it ends).
  const waited = economy.indexOf("shutdown: pulse still running after"), dropped = economy.indexOf("getCorporationStockLedger().dropOwedMark?.()"),
    finalCheckpoint = economy.indexOf('caller: "economy.shutdown"');
  assert.ok(waited > 0 && dropped > waited && finalCheckpoint > dropped, `order wait ${waited} < drop ${dropped} < checkpoint ${finalCheckpoint}`);
});

test("L2-3: boundedStage past the age cap runs the op with its own synchronous fence and the mark is gone", () => {
  const { repo, ledger, clock } = build({ stockOwedMaxMs: 15000 });
  repo.setBusy(true);
  ledger.boundedStage("stock.faction", op(ledger, { n: 0 }));
  clock.now += 16000;
  const before = repo.calls.sync;
  assert.equal(ledger.boundedStage("stock.faction", op(ledger, { n: 0 })), 7, "the op ran");
  assert.equal(repo.calls.sync, before + 1, "synchronous fence, not another staged one");
  assert.equal(ledger.stockOwedMark(), null);
});

test("L2-1: a READER is refused while owed even with a budget, and never eats the D ops' token (reader first in the pass)", () => {
  const { repo, ledger } = build();
  const budget = createCheckpointBudget({ persist: () => true, log: null });
  ledger.setStockCustodyBudget(budget);
  repo.setBusy(true);
  budget.beginTick(1000);
  ledger.boundedStage("stock.faction", op(ledger, { n: 0 }));
  assert.throws(() => ledger.stockOwedGate("stock.deployment"), error => persistence.isRefused(error), "reader first in the pass: refused");
  assert.equal(ledger.boundedStage("stock.faction", op(ledger, { n: 0 })), 7, "the D op after it still gets the token");
  assert.equal(budget.ticketCount(), 0, "the reader took no ticket");
  assert.equal(budget.counts()["stock.deployment"], undefined, "the reader never touched the budget");
  budget.endTick();
});

test("F8: stockOwedSettle pays ONE synchronous fence while owed and clears the mark; nothing owed = no fence", () => {
  const { repo, ledger } = build();
  assert.equal(ledger.stockOwedSettle("stock.deployment").outcome, "ok");
  assert.equal(repo.calls.sync, 0, "nothing owed, nothing paid");
  repo.setBusy(true);
  ledger.boundedStage("stock.faction", op(ledger, { n: 0 }));
  const before = repo.calls.sync;
  assert.equal(ledger.stockOwedSettle("stock.deployment").outcome, "settled");
  assert.equal(repo.calls.sync, before + 1, "one synchronous fence");
  assert.equal(ledger.stockOwedMark(), null, "the fence passed the mark");
  assert.equal(ledger.stockOwedSettle("stock.deployment").outcome, "ok");
  assert.equal(repo.calls.sync, before + 1);
});

test("F8: stockOwedSettle past the age cap also pays the fence (the mark was dropped by the check)", () => {
  const { repo, ledger, clock } = build({ stockOwedMaxMs: 15000 });
  repo.setBusy(true);
  ledger.boundedStage("stock.faction", op(ledger, { n: 0 }));
  clock.now += 16000;
  const before = repo.calls.sync;
  assert.equal(ledger.stockOwedSettle("stock.deployment").outcome, "settled");
  assert.equal(repo.calls.sync, before + 1);
  assert.equal(ledger.stockOwedMark(), null);
});

// Text between 'createCheckpointBudget({ persist: (nowMs, port) => {' and the closing '}, log });' of the shared budget.
function budgetPersistBlock(src) {
  const open = "createCheckpointBudget({ persist: (nowMs, port) => {";
  const start = src.indexOf(open);
  if (start < 0) return null;
  const end = src.indexOf("}, log });", start);
  return end < 0 ? null : src.slice(start, end);
}
test("the persist-block extractor bites: a planted stockOwed line inside the block is seen, one outside is not, and a missing block is null", () => {
  const block = "createCheckpointBudget({ persist: (nowMs, port) => {\n  return persistStateDurably(nowMs);\n";
  const src = `x\n${block}}, log });\nconst stockOwedBudget = 1;`;
  assert.equal(budgetPersistBlock(src).includes("stockOwed"), false, "stockOwedBudget after the block is not part of it");
  const planted = src.replace("return persistStateDurably(nowMs);", "stockOwedBudget.checkpoint(); return persistStateDurably(nowMs);");
  assert.equal(budgetPersistBlock(planted).includes("stockOwed"), true);
  assert.equal(budgetPersistBlock("nothing here"), null);
});
