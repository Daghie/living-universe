"use strict";

// Op 98000001-16 custody credit (18 Dec 2026, owner option B). The engine removed the op's corp hulls without a custody
// write-off, so custody holds MORE ore than the retained hull rows. recoverCompletedCorpHold(..., { custodyExcess: "credit" })
// credits the custody figure (everything mined) for an all-dropped hold when rows <= custody for EVERY type, once.
// Red on 43b1ba0e1 (design rows r1-r6 of internal-docs/03-corp/DIAG-op16-holdmismatch-20261218.md): the option does not exist,
// so r1/r5/r6 end in CORP_MINING_HOLD_MISMATCH; r2/r3/r3b/r4 pin what must NOT change.

const test = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const path = require("node:path");


const { A, B, OP, HULL, world } = require("./helpers/custodyWorld");
const row = (cargoID, typeID, quantity) => ({ cargoID, entityID: 9_400_001, ownerID: 5_001, typeID, quantity, miningRevision: 3, corpMiningHold: "h", moduleID: 0 });
const oldManifestID = (hold) => "corp-mining:" + crypto.createHash("sha256")
  .update(JSON.stringify([hold.corpOp, hold.rows.map((entry) => [entry.cargoID, entry.miningRevision])])).digest("hex");
const holdingsOf = (w) => w.service.getEntityHoldings(HULL);
const CREDIT = { custodyExcess: "credit" };
const NOW = 40_000;

test("r1 op-16 shape: custody {A:100,B:50}, rows {A:30} - refused today, credited from custody once with the option", () => {
  const off = world({ holdings: { [A]: 100, [B]: 50 }, rows: [row(1, A, 30)] });
  const refused = off.service.recoverCompletedCorpHold(off.holdFor(), NOW, off.credit);
  assert.equal(refused.pending, true);
  assert.equal(refused.errorMsg, "CORP_MINING_HOLD_MISMATCH", "today's behaviour: every retry ends in the mismatch");

  const w = world({ holdings: { [A]: 100, [B]: 50 }, rows: [row(1, A, 30)] });
  const hold = w.holdFor();
  const result = w.service.recoverCompletedCorpHold(hold, NOW, w.credit, CREDIT);
  assert.equal(result.success, true, JSON.stringify(result));
  assert.deepEqual(w.credits, [[[B, 50], [A, 100]]], "the custody figure is credited: everything mined");
  assert.equal(w.saved[0].trigger, "paid_mining_cold_handoff", "the one trigger the real op credit accepts with observationResumeAtMs");
  assert.notEqual(w.saved[0].manifestID, oldManifestID(hold), "the custody-excess marker keeps the id apart from today's");
  assert.deepEqual(w.debited, [1], "the retained rows are debited");
  assert.deepEqual(holdingsOf(w), {}, "the holding is gone");
  assert.deepEqual(result.credited.map((line) => [line.typeID, line.quantity]), [[B, 50], [A, 100]]);
  const text = w.lines.join("\n");
  assert.match(text, /type 1230 custody 100, rows 30, credited 100/);
  assert.match(text, /type 1228 custody 50, rows 0, credited 50/);
  assert.match(text, /excess 120 credited from custody \(hull rows removed without a custody write-off\)/);
  // second run (rows are gone, holding is gone): nothing more
  const again = w.service.recoverCompletedCorpHold(w.holdFor(), NOW + 60_000, w.credit, CREDIT);
  assert.equal(again.success, true);
  assert.equal(w.credits.length, 1, "credited once");
  assert.equal(w.saved.length, 1);
});

test("r1b custody with no rows at all (every row removed) is credited from custody too", () => {
  const w = world({ holdings: { [A]: 70 }, rows: [] });
  const result = w.service.recoverCompletedCorpHold(w.holdFor(), NOW, w.credit, CREDIT);
  assert.equal(result.success, true, JSON.stringify(result));
  assert.deepEqual(w.credits, [[[A, 70]]]);
  assert.deepEqual(holdingsOf(w), {});
});

test("r2 refusal: custody below the rows, or a row type missing in custody, stays CORP_MINING_HOLD_MISMATCH with the option ON", () => {
  for (const [holdings, rows] of [[{ [A]: 20 }, [row(1, A, 30)]], [{ [A]: 100 }, [row(1, B, 10)]], [{ [A]: 100 }, [row(1, A, 30), row(2, B, 10)]]]) {
    const w = world({ holdings, rows });
    const result = w.service.recoverCompletedCorpHold(w.holdFor(), NOW, w.credit, CREDIT);
    assert.equal(result.pending, true, JSON.stringify(holdings));
    assert.equal(result.errorMsg, "CORP_MINING_HOLD_MISMATCH");
    assert.equal(w.credits.length, 0, "nothing credited");
    assert.deepEqual(w.debited, [], "nothing debited");
    assert.equal(w.saved.length, 0);
    assert.deepEqual(holdingsOf(w), holdings, "the holding is unchanged");
    assert.doesNotMatch(w.lines.join("\n"), /credited from custody/);
  }
});

test("r2b mixed hold: type A custody > rows but type B custody < rows - the whole hold is refused, no partial credit of A", () => {
  const w = world({ holdings: { [A]: 100, [B]: 5 }, rows: [row(1, A, 30), row(2, B, 10)] });
  const result = w.service.recoverCompletedCorpHold(w.holdFor(), NOW, w.credit, CREDIT);
  assert.equal(result.errorMsg, "CORP_MINING_HOLD_MISMATCH");
  assert.equal(w.credits.length, 0);
  assert.deepEqual(holdingsOf(w), { [A]: 100, [B]: 5 });
});

test("r3 option OFF (op 15 / any other op) with the r1 shape: unchanged mismatch; a hold that is not all-dropped is never custody-credited", () => {
  for (const options of [undefined, {}, { custodyExcess: "writeOff" }, { custodyExcess: true }]) {
    const w = world({ holdings: { [A]: 100, [B]: 50 }, rows: [row(1, A, 30)] });
    const result = w.service.recoverCompletedCorpHold(w.holdFor(), NOW, w.credit, options);
    assert.equal(result.errorMsg, "CORP_MINING_HOLD_MISMATCH", JSON.stringify(options));
    assert.equal(w.credits.length, 0);
  }
  const w = world({ holdings: { [A]: 100, [B]: 50 }, rows: [row(1, A, 30)] });
  const result = w.service.recoverCompletedCorpHold(w.holdFor({ allDropped: false }), NOW, w.credit, CREDIT);
  assert.equal(result.errorMsg, "CORP_MINING_HOLD_MISMATCH", "a hold with a completed extraction keeps today's rules");
  assert.equal(w.credits.length, 0);
});

test("r3b equal case unchanged: custody == rows credits the rows with the same manifest id as before, with the option ON or OFF", () => {
  for (const options of [undefined, CREDIT]) {
    const w = world({ holdings: { [A]: 30 }, rows: [row(1, A, 30)] });
    const hold = w.holdFor();
    const result = w.service.recoverCompletedCorpHold(hold, NOW, w.credit, options);
    assert.equal(result.success, true, JSON.stringify(result));
    assert.deepEqual(w.credits, [[[A, 30]]]);
    assert.equal(w.saved[0].manifestID, oldManifestID(hold), "no custody-excess marker in the id");
    assert.equal(w.saved[0].trigger, "paid_mining_cold_handoff");
    assert.doesNotMatch(w.lines.join("\n"), /credited from custody/);
    assert.equal(result.credited, undefined);
  }
});

test("r4 a hold with a proven extraction (not all-dropped) keeps today's repair path", () => {
  const w = world({ holdings: { [A]: 20 }, rows: [row(1, A, 30)], proven: [[1, 20]] });
  const result = w.service.recoverCompletedCorpHold(w.holdFor({ allDropped: false }), NOW, w.credit, CREDIT);
  assert.equal(result.success, true, JSON.stringify(result));
  assert.deepEqual(w.credits, [[[A, 30]]], "the proven extraction is repaired into custody and the rows are credited");
  assert.doesNotMatch(w.lines.join("\n"), /credited from custody/);
});

test("r5 credit pending after the rows were debited: the saved delivery settles later, the same lines, once, and no second delivery is built", () => {
  const w = world({ holdings: { [A]: 100, [B]: 50 }, rows: [row(1, A, 30)] });
  w.setCredit("pending");
  const first = w.service.recoverCompletedCorpHold(w.holdFor(), NOW, w.credit, CREDIT);
  assert.equal(first.pending, true);
  assert.deepEqual(w.debited, [1], "rows debited, credit in flight");
  assert.equal(w.saved.length, 1);
  const id = w.saved[0].manifestID;
  // a retry through the hold scan while the delivery is in flight must not build a 2nd delivery from the (now empty) rows
  const retry = w.service.recoverCompletedCorpHold(w.holdFor(), NOW + 60_000, w.credit, CREDIT);
  assert.equal(retry.pending, true);
  assert.equal(w.saved.length, 1, "no second manifest");
  w.setCredit("ok");
  const settled = w.service.recoverCorpHandoffs(98_000_001, OP, NOW + 120_000, w.credit);
  assert.equal(settled.success, true, JSON.stringify(settled));
  assert.deepEqual(w.credits, [[[B, 50], [A, 100]]], "credited once, the same lines");
  assert.equal(w.d.read(`/deliveriesByManifestID/${id}`).status, "delivered");
  assert.deepEqual(holdingsOf(w), {});
});

test("r6 ledger: outstanding falls by the custody total, delivered rises by it, nothing is written off", () => {
  const w = world({ holdings: { [A]: 100, [B]: 50 }, rows: [row(1, A, 30)] });
  w.service.recoverCompletedCorpHold(w.holdFor(), NOW, w.credit, CREDIT);
  const ledger = w.service.getLedgerSnapshot();
  assert.equal(ledger.minedUnits, 150);
  assert.equal(ledger.deliveredUnits, 150);
  assert.equal(ledger.outstandingUnits, 0);
  assert.equal(ledger.writtenOffUnits, 0);
  assert.equal(ledger.minedUnits, ledger.deliveredUnits + ledger.writtenOffUnits + ledger.outstandingUnits);
});

// B5a item 1: the service's own lazy logger (no injected logger) must carry the per-hold lines. Red on LU 1.0:
// `log?.warn?.(` read the still-null lazy variable, so every "type N custody X, rows Y" line was dropped.
test("b5a-1 per-hold custody lines reach the module logger when no logger was injected", () => {
  const logger = require(path.join(__dirname, "..", "src", "utils", "logger"));
  const seen = [];
  const original = logger.warn;
  logger.warn = (line) => { seen.push(String(line)); };
  try {
    const w = world({ holdings: { [A]: 100, [B]: 50 }, rows: [row(1, A, 30)], defaultLogger: true });
    const result = w.service.recoverCompletedCorpHold(w.holdFor(), NOW, w.credit, CREDIT);
    assert.equal(result.success, true, JSON.stringify(result));
  } finally {
    logger.warn = original;
  }
  const text = seen.join("\n");
  assert.match(text, /type 1230 custody 100, rows 30, credited 100/);
  assert.match(text, /type 1228 custody 50, rows 0, credited 50/);
  assert.match(text, /excess 120 credited from custody/);
});
