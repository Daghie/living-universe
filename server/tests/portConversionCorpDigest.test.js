"use strict";

// Port 261126.2: member-digest plan for corporationRuntime corporation rows (owner-felt lag: the typed flush of
// 30 rows / 0.8 MB with ~2000 wallet receipts blocked the game thread > 5 s). One changed receipt of 2000 must
// rewrite that receipt's row only; the division row is updated in place, its other children by their own digest.
// Counts are rows that really got written: AFTER INSERT triggers on the receipt / division / journal tables.
// Mutant: the same save WITHOUT digests (what a store with no plan sends) rewrites all of them.
// Round trip: after every incremental save the corporation reads back equal to the saved document.

const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const test = require("node:test");
const Database = require("better-sqlite3");

const { installRuntimeTable } = require("../src/gameStore/shared-schema/install");
const { hasSubtreeDigests, subtreeDigests } = require("../src/gameStore/shared-schema/subtreeDigests");
const { receiptMap } = require("./helpers/corpWalletReceipts");

const TABLE = "corporationRuntime";
const KEY = "corporations\u001f98000001";
const OTHER_KEY = "corporations\u001f98000002";
const RECEIPTS = 2000;
const NOW = 1764300000000;

function journalEntry(n) {
  return { transactionID: n, transactionDate: "134000000000000000", amount: n, balance: n };
}

function corpDoc(receipts = RECEIPTS) {
  return {
    version: 1,
    wallet: {
      lpBalance: 0,
      divisions: {
        1000: { key: 1000, balance: 1_000_000, journal: [journalEntry(1), journalEntry(2)], transactions: [],
          adjustmentReceipts: receiptMap(receipts, NOW), nodeGraphRewardReceipts: { n1: { amount: 5 } } },
        1001: { key: 1001, balance: 5, journal: [], transactions: [], adjustmentReceipts: receiptMap(3, NOW, 60_000, "z") },
      },
    },
  };
}

const COUNTED = [
  ["receipt", "corp_runtime_wallet_adjustments"], ["graph", "corp_runtime_wallet_graph_rewards"],
  ["division", "corp_runtime_wallet_divisions"], ["journal", "corp_runtime_wallet_journal"],
];

function open() {
  const dir = fs.mkdtempSync(path.join(process.env.TMPDIR || os.tmpdir(), "cdigest-"));
  const db = new Database(path.join(dir, "s.sqlite"));
  db.pragma("foreign_keys = ON");
  installRuntimeTable(db, TABLE, "corporationRuntimeSchema.js");
  db.exec(`CREATE TABLE ledger (name TEXT NOT NULL, n INTEGER NOT NULL DEFAULT 0);
    INSERT INTO ledger(name) VALUES ${COUNTED.map(([name]) => `('${name}')`).join(", ")};
    ${COUNTED.map(([name, table]) => `CREATE TRIGGER count_${name} AFTER INSERT ON ${table}
      BEGIN UPDATE ledger SET n = n + 1 WHERE name = '${name}'; END;`).join("\n")}`);
  return db;
}

function counts(db) {
  return Object.fromEntries(db.prepare("SELECT name, n FROM ledger").all().map(r => [r.name, r.n]));
}

function save(db, doc, { digests = true, key = KEY } = {}) {
  const json = JSON.stringify(doc);
  const before = counts(db);
  if (digests) {
    db.prepare(`INSERT INTO "${TABLE}"(key, json, subtree_digests) VALUES (?, jsonb(?), jsonb(?))`)
      .run(key, json, subtreeDigests(TABLE, key, json));
  } else {
    db.prepare(`INSERT INTO "${TABLE}"(key, json) VALUES (?, jsonb(?))`).run(key, json);
  }
  const after = counts(db);
  return Object.fromEntries(COUNTED.map(([name]) => [name, after[name] - before[name]]));
}

function readBack(db, key = KEY) {
  return JSON.parse(db.prepare(`SELECT json FROM "${TABLE}" WHERE key = ?`).get(key).json);
}

function rowCount(db, table) {
  return db.prepare(`SELECT count(*) AS n FROM ${table}`).get().n;
}

test("the store registers a digest plan for corporationRuntime corporation rows", () => {
  assert.equal(hasSubtreeDigests(TABLE), true);
  const digests = JSON.parse(subtreeDigests(TABLE, KEY, JSON.stringify(corpDoc())));
  assert.ok(digests["wallet/divisions/1000/adjustmentReceipts/k5"], "per-receipt digest present");
  assert.ok(digests["wallet/divisions/1000/journal"], "other division children digested whole");
  assert.equal(subtreeDigests(TABLE, "corporations", "{}"), null, "the group wrapper row has no digests");
  assert.equal(subtreeDigests(TABLE, "alliances\u001f1", "{}"), null, "other groups keep whole-row saves");
});

test("first save writes everything; one changed receipt of 2000 rewrites exactly that row", () => {
  const db = open();
  const doc = corpDoc();
  assert.equal(save(db, doc).receipt, RECEIPTS + 3);
  assert.deepStrictEqual(readBack(db), doc);
  doc.wallet.divisions["1000"].adjustmentReceipts.k777.fingerprint = "changed";
  const wrote = save(db, doc);
  assert.deepStrictEqual(wrote, { receipt: 1, graph: 0, division: 0, journal: 0 }, "one receipt row, nothing else");
  assert.deepStrictEqual(readBack(db), doc);
  assert.equal(rowCount(db, "corp_runtime_wallet_adjustments"), RECEIPTS + 3);
  db.close();
});

test("a new receipt with a balance change: the new receipt only; the division row is updated, not re-inserted", () => {
  const db = open();
  const doc = corpDoc();
  save(db, doc);
  const division = doc.wallet.divisions["1000"];
  division.adjustmentReceipts.knew = { fingerprint: "fp-new", result: { success: true, data: { balance: 9 } } };
  division.balance += 10;
  const rowId = db.prepare("SELECT row_id FROM corp_runtime_wallet_divisions WHERE member_key = '1000'").get().row_id;
  const wrote = save(db, doc);
  assert.deepStrictEqual(wrote, { receipt: 1, graph: 0, division: 0, journal: 0 });
  assert.equal(db.prepare("SELECT row_id FROM corp_runtime_wallet_divisions WHERE member_key = '1000'").get().row_id, rowId);
  assert.deepStrictEqual(readBack(db), doc);
  db.close();
});

test("trim: removed receipts are gone, nothing else is rewritten", () => {
  const db = open();
  const doc = corpDoc();
  save(db, doc);
  for (let n = 0; n < 300; n += 1) delete doc.wallet.divisions["1000"].adjustmentReceipts[`k${n}`];
  const wrote = save(db, doc);
  assert.deepStrictEqual(wrote, { receipt: 0, graph: 0, division: 0, journal: 0 });
  assert.deepStrictEqual(readBack(db), doc);
  assert.equal(rowCount(db, "corp_runtime_wallet_adjustments"), RECEIPTS - 300 + 3);
  db.close();
});

test("a changed journal rewrites that array only; a new division is written whole; a removed division cascades", () => {
  const db = open();
  const doc = corpDoc();
  save(db, doc);
  doc.wallet.divisions["1000"].journal.push(journalEntry(3));
  assert.deepStrictEqual(save(db, doc), { receipt: 0, graph: 0, division: 0, journal: 3 }, "the 3-entry journal is rewritten whole");
  assert.deepStrictEqual(readBack(db), doc);
  doc.wallet.divisions["1002"] = { key: 1002, balance: 1, journal: [], transactions: [], adjustmentReceipts: receiptMap(4, NOW, 1000, "w") };
  assert.deepStrictEqual(save(db, doc), { receipt: 4, graph: 0, division: 1, journal: 0 });
  assert.deepStrictEqual(readBack(db), doc);
  delete doc.wallet.divisions["1001"];
  assert.deepStrictEqual(save(db, doc), { receipt: 0, graph: 0, division: 0, journal: 0 });
  assert.deepStrictEqual(readBack(db), doc);
  assert.equal(rowCount(db, "corp_runtime_wallet_adjustments"), RECEIPTS + 4, "the removed division's receipts cascaded away");
  db.close();
});

test("LU extension keys on a division and a receipt survive in-place updates and read back equal", () => {
  const db = open();
  const doc = corpDoc(20);
  doc.wallet.divisions["1000"].luNote = { by: "lu", n: 1 };
  doc.wallet.divisions["1000"].adjustmentReceipts.k3.luTag = "a";
  save(db, doc);
  assert.deepStrictEqual(readBack(db), doc);
  doc.wallet.divisions["1000"].luNote.n = 2;
  doc.wallet.divisions["1000"].adjustmentReceipts.k3.luTag = "b";
  const wrote = save(db, doc);
  assert.equal(wrote.receipt, 1);
  assert.deepStrictEqual(readBack(db), doc);
  delete doc.wallet.divisions["1000"].luNote;
  save(db, doc);
  assert.deepStrictEqual(readBack(db), doc);
  db.close();
});

test("a receipt key the JSON path cannot carry (quote, backslash) is always rewritten and never errors", () => {
  const db = open();
  const doc = corpDoc(10);
  doc.wallet.divisions["1000"].adjustmentReceipts['we"ird'] = { fingerprint: "q", result: { success: true } };
  doc.wallet.divisions["1000"].adjustmentReceipts["back\\slash"] = { fingerprint: "b", result: { success: true } };
  save(db, doc);
  doc.wallet.divisions["1000"].balance += 1;
  const wrote = save(db, doc);
  assert.equal(wrote.receipt, 2, "only the two undigestable keys are rewritten");
  assert.deepStrictEqual(readBack(db), doc);
  db.close();
});

test("another corporation row and a change that leaves wallet alone write no wallet rows", () => {
  const db = open();
  const doc = corpDoc(50);
  save(db, doc);
  save(db, corpDoc(5), { key: OTHER_KEY });
  doc.welcomeMail = "hello";
  assert.deepStrictEqual(save(db, doc), { receipt: 0, graph: 0, division: 0, journal: 0 });
  assert.deepStrictEqual(readBack(db), doc);
  assert.deepStrictEqual(readBack(db, OTHER_KEY), corpDoc(5));
  db.close();
});

test("bite: the same one-receipt change saved without digests (no plan) rewrites all receipts", () => {
  const db = open();
  const doc = corpDoc();
  save(db, doc);
  doc.wallet.divisions["1000"].adjustmentReceipts.k777.fingerprint = "changed";
  const wrote = save(db, doc, { digests: false });
  assert.equal(wrote.receipt, RECEIPTS + 3);
  assert.deepStrictEqual(readBack(db), doc);
  db.close();
});

test("control: a changed receipt is never skipped (its new value is read back)", () => {
  const db = open();
  const doc = corpDoc(200);
  save(db, doc);
  doc.wallet.divisions["1000"].adjustmentReceipts.k50.result = { success: false, error: "x" };
  save(db, doc);
  assert.equal(readBack(db).wallet.divisions["1000"].adjustmentReceipts.k50.result.error, "x");
  db.close();
});

function median(values) {
  return [...values].sort((a, b) => a - b)[Math.floor(values.length / 2)];
}

// One-receipt change (and an identical save) at N receipts: median ms over 9 saves.
function timeSaves(digests, receipts, identical = false) {
  const db = open();
  const doc = corpDoc(receipts);
  save(db, doc, { digests });
  const ms = [];
  for (let i = 0; i < 9; i += 1) {
    if (!identical) doc.wallet.divisions["1000"].adjustmentReceipts[`k${i * 7}`].fingerprint = `c${i}-${digests}`;
    const start = process.hrtime.bigint();
    save(db, doc, { digests });
    ms.push(Number(process.hrtime.bigint() - start) / 1e6);
  }
  db.close();
  return median(ms);
}

// Before the fix (b51e903a8, stock row writes): 2923 ms for the same save at N = 2000 (cd1 run, 28 Nov), 6.9 s on
// P2a's 5008-receipt bench. The no-digest column below is the in-place trigger with no saved digests: every receipt row
// is written again (the row-count bite above), so it is the "plan removed" cost with the join-order fix.
test("timing: a one-receipt and an identical save at 2000 receipts stay within the load-proof bound (target 250 ms on a quiet slot)", () => {
  const rows = [];
  for (const n of [100, 1000, 2000]) {
    const withDigests = timeSaves(true, n);
    const same = timeSaves(true, n, true);
    const without = timeSaves(false, n);
    rows.push({ receipts: n, digestMs: +withDigests.toFixed(1), identicalMs: +same.toFixed(1), noDigestMs: +without.toFixed(1) });
    if (n === 2000) {
      // 250 ms is the target on a quiet slot (measured 76-88 ms, cd5); under slot load only a loose sanity bound is stable.
      assert.ok(withDigests < 1500, `one-receipt save of 2000 receipts: ${withDigests} ms`);
      assert.ok(same < 1500, `identical save of 2000 receipts: ${same} ms`);
      assert.ok(same < withDigests, "an identical save is cheaper than a changed one");
    }
  }
  console.log("CORP-DIGEST-TIMING " + JSON.stringify(rows));
});
