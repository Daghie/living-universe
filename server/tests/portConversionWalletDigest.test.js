"use strict";

// Port 261126.2: member-digest plan for walletAuthorityState corporation rows (the wallet authority process keeps corp
// wallets there; same wallet.divisions.adjustmentReceipts shape as corporationRuntime, see portConversionCorpDigest).
// One changed receipt of 2000 rewrites that receipt's row only and the save stays under the 250 ms coord target.

const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const test = require("node:test");
const Database = require("better-sqlite3");

const { installRuntimeTable } = require("../src/gameStore/shared-schema/install");
const { hasSubtreeDigests, subtreeDigests } = require("../src/gameStore/shared-schema/subtreeDigests");
const { receiptMap } = require("./helpers/corpWalletReceipts");
const { tryWriteCorporationCharge } = require("../src/gameStore/shared-schema/walletChargeSql");

const TABLE = "walletAuthorityState";
const KEY = "corporation:98000001";
const RECEIPTS = 2000;
const NOW = 1764300000000;

function walletDoc(receipts = RECEIPTS) {
  return { corporationID: 98000001, wallet: { billBalance: 0, lpBalance: 0, divisions: {
    1000: { key: 1000, balance: 100, journal: [], transactions: [], marketTransactions: [],
      adjustmentReceipts: receiptMap(receipts, NOW), nodeGraphRewardReceipts: { n1: { amount: 5, data: { a: 1 } } } },
    1001: { key: 1001, balance: 5, journal: [], transactions: [], marketTransactions: [],
      adjustmentReceipts: receiptMap(3, NOW, 60_000, "z"), nodeGraphRewardReceipts: {} },
  } } };
}

const COUNTED = [["receipt", "corporation_wallet_adjustment_receipts"], ["graph", "corporation_wallet_nodegraph_receipts"],
  ["division", "corporation_wallet_divisions"]];

function open() {
  const dir = fs.mkdtempSync(path.join(process.env.TMPDIR || os.tmpdir(), "cdwallet-"));
  const db = new Database(path.join(dir, "s.sqlite"));
  db.pragma("foreign_keys = ON");
  installRuntimeTable(db, TABLE, "walletSchema.js");
  db.exec(`CREATE TABLE ledger (name TEXT NOT NULL, n INTEGER NOT NULL DEFAULT 0);
    INSERT INTO ledger(name) VALUES ${COUNTED.map(([name]) => `('${name}')`).join(", ")};
    ${COUNTED.map(([name, table]) => `CREATE TRIGGER count_${name} AFTER INSERT ON ${table}
      BEGIN UPDATE ledger SET n = n + 1 WHERE name = '${name}'; END;`).join("\n")}`);
  return db;
}

const counts = db => Object.fromEntries(db.prepare("SELECT name, n FROM ledger").all().map(r => [r.name, r.n]));

function save(db, doc, { digests = true } = {}) {
  const json = JSON.stringify(doc);
  const before = counts(db);
  if (digests) {
    db.prepare(`INSERT INTO "${TABLE}"(key, json, subtree_digests) VALUES (?, jsonb(?), jsonb(?))`)
      .run(KEY, json, subtreeDigests(TABLE, KEY, json));
  } else {
    db.prepare(`INSERT INTO "${TABLE}"(key, json) VALUES (?, jsonb(?))`).run(KEY, json);
  }
  const after = counts(db);
  return Object.fromEntries(COUNTED.map(([name]) => [name, after[name] - before[name]]));
}

const readBack = db => JSON.parse(db.prepare(`SELECT json FROM "${TABLE}" WHERE key = ?`).get(KEY).json);

test("the store registers a digest plan for walletAuthorityState corporation rows, not character rows", () => {
  assert.equal(hasSubtreeDigests(TABLE), true);
  const digests = JSON.parse(subtreeDigests(TABLE, KEY, JSON.stringify(walletDoc())));
  assert.ok(digests["wallet/divisions/1000/adjustmentReceipts/k5"]);
  assert.equal(subtreeDigests(TABLE, "character:1", "{}"), null, "character wallets keep whole-row saves");
});

test("first save writes everything; one changed receipt of 2000 rewrites exactly that row; balance updates in place", () => {
  const db = open();
  const doc = walletDoc();
  assert.equal(save(db, doc).receipt, RECEIPTS + 3);
  assert.deepStrictEqual(readBack(db), doc);
  doc.wallet.divisions["1000"].adjustmentReceipts.k777.fingerprint = "changed";
  doc.wallet.divisions["1000"].balance += 7;
  assert.deepStrictEqual(save(db, doc), { receipt: 1, graph: 0, division: 0 });
  assert.deepStrictEqual(readBack(db), doc);
  db.close();
});

test("added and removed receipts and divisions round-trip", () => {
  const db = open();
  const doc = walletDoc(300);
  save(db, doc);
  delete doc.wallet.divisions["1000"].adjustmentReceipts.k1;
  doc.wallet.divisions["1000"].adjustmentReceipts.knew = { fingerprint: "n", result: { success: true } };
  doc.wallet.divisions["1000"].nodeGraphRewardReceipts.n2 = { amount: 1, data: {} };
  delete doc.wallet.divisions["1001"];
  const wrote = save(db, doc);
  assert.deepStrictEqual(wrote, { receipt: 1, graph: 1, division: 0 });
  assert.deepStrictEqual(readBack(db), doc);
  assert.equal(db.prepare("SELECT count(*) AS n FROM corporation_wallet_adjustment_receipts").get().n, 300);
  db.close();
});

test("bite: the same one-receipt change saved without digests (no plan) rewrites every receipt", () => {
  const db = open();
  const doc = walletDoc();
  save(db, doc);
  doc.wallet.divisions["1000"].adjustmentReceipts.k777.fingerprint = "changed";
  assert.equal(save(db, doc, { digests: false }).receipt, RECEIPTS + 3);
  assert.deepStrictEqual(readBack(db), doc);
  db.close();
});

test("timing: a one-receipt and an identical save at 2000 receipts stay within the load-proof bound (target 250 ms on a quiet slot)", () => {
  const db = open();
  const doc = walletDoc();
  save(db, doc);
  const timed = change => {
    const ms = [];
    for (let i = 0; i < 7; i += 1) {
      if (change) doc.wallet.divisions["1000"].adjustmentReceipts[`k${i * 7}`].fingerprint = `c${i}`;
      const start = process.hrtime.bigint();
      save(db, doc);
      ms.push(Number(process.hrtime.bigint() - start) / 1e6);
    }
    return [...ms].sort((a, b) => a - b)[3];
  };
  const one = timed(true);
  const same = timed(false);
  console.log("WALLET-DIGEST-TIMING " + JSON.stringify({ receipts: RECEIPTS, oneReceiptMs: +one.toFixed(1), identicalMs: +same.toFixed(1) }));
  // 250 ms is the target on a quiet slot (measured 51-54 / 7-8 ms, cd5/cd6); under slot load only a loose bound is stable.
  assert.ok(one < 1500, `one-receipt save ${one} ms`);
  assert.ok(same < 1500, `identical save ${same} ms`);
  db.close();
});

// R26 G1: the stock industry-debit fast path writes rows directly; the saved digests must follow, else a later save
// whose children equal the pre-debit text is judged unchanged and keeps the debit's rows.
function debitDoc(base) {
  const id = "industry-install:1:wallet:debit";
  const next = JSON.parse(JSON.stringify(base));
  const entry = { transactionID: 9, transactionDate: "134000000000000000", accountKey: 1000, entryTypeID: 1, ownerID1: 1, ownerID2: 2,
    referenceID: 3, amount: -5, balance: 95, currency: 1, sortValue: 1, description: "debit" };
  const division = next.wallet.divisions["1000"];
  division.balance = 95;
  division.journal = [entry];
  division.transactions = [entry];
  const result = { success: true, data: { corporationID: 98000001, accountKey: 1000, balance: 95, delta: -5 } };
  division.adjustmentReceipts[id] = { fingerprint: "fp-debit", result };
  next.wallet.authorityReceipts = [{ commandID: id, commandType: "corporation.adjust-isk", committedAt: "t", fingerprint: "fp", result }];
  return next;
}

function withBase() {
  const db = open();
  const doc = walletDoc(20);
  doc.wallet.authorityReceipts = [];
  save(db, doc);
  return { db, doc };
}

test("G1: after the industry-debit fast path the saved digests follow, so reverting the debit text is written, not skipped", () => {
  const { db, doc } = withBase();
  const debited = debitDoc(doc);
  assert.equal(tryWriteCorporationCharge(db, KEY, JSON.stringify(debited)), true, "the fast path took the debit");
  assert.deepStrictEqual(readBack(db), debited);
  save(db, doc);
  assert.deepStrictEqual(readBack(db), doc, "children equal to the pre-debit text are rewritten");
  db.close();
});

test("bite: with the digests left at their pre-debit value the same save is judged unchanged and keeps the debit rows", () => {
  const { db, doc } = withBase();
  const before = db.prepare(`SELECT subtree_digests AS d FROM corporation_wallet_owners WHERE legacy_key = ?`).get(KEY).d;
  assert.equal(tryWriteCorporationCharge(db, KEY, JSON.stringify(debitDoc(doc))), true);
  db.prepare(`UPDATE corporation_wallet_owners SET subtree_digests = ? WHERE legacy_key = ?`).run(before, KEY);
  save(db, doc);
  assert.notDeepStrictEqual(readBack(db), doc, "a stale digest keeps the debit's ledger rows (the failure the update prevents)");
  db.close();
});
