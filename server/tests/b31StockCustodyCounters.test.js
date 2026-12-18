"use strict";

// b31 save-fence P3c-B (R19): the counters the 10k bounded OFF/ON pair reads - staged / refused / readerRefused / ageSync /
// settleFences / departureWaits - and the one aggregated INFO line per 60 s of sim time (lazy: the next event emits it).
require("./helpers/testEnv")();
const test = require("node:test");
const assert = require("node:assert/strict");

const { createCorporationStockLedger } = require("../src/space/npc/ambientTraffic/livingCorporationStock");

function fakeRepo() {
  const rows = new Map(); let epoch = 0, busy = false;
  return {
    ensureTable: () => ({ success: true }),
    read: (_t, p) => rows.has(p) ? { success: true, data: rows.get(p) } : { success: false, errorMsg: "ENTRY_NOT_FOUND" },
    write: (_t, p, v) => { rows.set(p, v); return { success: true }; }, remove: (_t, p) => { rows.delete(p); return { success: true }; },
    flushTableSync() { epoch += 1; busy = false; return { success: true }; },
    getTableJournalEpoch: () => epoch, isDurableFenceQueueEnabled: () => true,
    flushTableAsync() { if (busy) return { success: true, blocked: true, flushed: false }; epoch += 1; return { success: true, flushed: true, handedOff: true }; },
    setBusy(v) { busy = v; },
  };
}
function build(extra = {}) {
  const repo = fakeRepo(), clock = { now: 1000 }, infos = [];
  const ledger = createCorporationStockLedger({ repo, now: () => clock.now, logger: { info: line => infos.push(line), warn() {}, error() {} }, ...extra });
  return { repo, ledger, clock, infos };
}
const op = ledger => () => { ledger.fenceStock(); return 1; };

test("P3c-B: counters follow staged / refused / readerRefused / settleFences / departure waits", () => {
  const { repo, ledger } = build();
  assert.deepEqual(ledger.custodyCounters(), { staged: 0, refused: 0, readerRefused: 0, ageSync: 0, settleFences: 0, departureWaits: 0 });
  repo.setBusy(true);
  ledger.boundedStage("stock.faction", op(ledger));
  assert.throws(() => ledger.boundedStage("stock.faction", op(ledger)));
  assert.throws(() => ledger.stockOwedGate("stock.deployment"));
  ledger.stockOwedSettle("stock.deployment");
  ledger.noteCustody("departureWaits");
  assert.deepEqual(ledger.custodyCounters(), { staged: 1, refused: 1, readerRefused: 1, ageSync: 0, settleFences: 1, departureWaits: 1 });
});

test("P3c-B: an age-cap sync counts as ageSync for both a stager and a reader", () => {
  const { repo, ledger, clock } = build();
  repo.setBusy(true);
  ledger.boundedStage("stock.faction", op(ledger));
  clock.now += 16000;
  ledger.stockOwedGate("stock.deployment");
  assert.equal(ledger.custodyCounters().ageSync, 1);
});

test("P3c-B: one aggregated [StockCustody] line per 60 s of sim time, emitted by the next event", () => {
  // the age cap must outlast the 61 s step, or the second stage would be an age-cap sync (no refusal)
  const { repo, ledger, clock, infos } = build({ stockOwedMaxMs: 600000 });
  repo.setBusy(true);
  ledger.boundedStage("stock.faction", op(ledger));
  assert.equal(infos.filter(line => /\[StockCustody\]/.test(line)).length, 0, "nothing before 60 s");
  clock.now += 61_000;
  assert.throws(() => ledger.boundedStage("stock.faction", op(ledger)));
  const lines = infos.filter(line => /\[StockCustody\]/.test(line));
  assert.equal(lines.length, 1);
  assert.match(lines[0], /staged=1 refused=1 readerRefused=0 ageSync=0 settleFences=0 departureWaits=0/);
});

test("P3c-B (source pin): departureState counts a wait", () => {
  const source = require("node:fs").readFileSync(require("node:path").join(__dirname, "..", "src", "space", "npc", "ambientTraffic", "livingDeploymentSupply.js"), "utf8");
  assert.match(source, /getLedger\(\)\.noteCustody\?\.\("departureWaits"\)/);
});
