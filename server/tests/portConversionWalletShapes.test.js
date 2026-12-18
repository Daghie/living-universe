"use strict";

// Port 261126.2 (G1 stage A RED 28 Nov 03:16): stock `db:migrate-shared` refused
// walletAuthorityState[corporation:98000001] ("Invalid corporation_wallets field or
// shape"). Cause (code): LU's corporation wallet carries `operationsByID` (corpWalletState
// applyCorporationWalletOperation, corporationRuntimeState wallet normaliser) and the
// wallet authority seeds its corporation row from that wallet wholesale
// (walletAuthorityOwnerState.seedCorporationRuntime), while stock's corporation_wallets
// record is strict. This suite builds a legacy fixture store from LU-shaped wallet rows
// (no copied world), runs the converter's own steps (install typed schema + key/json insert,
// as migrateSharedStore.convertTable does; the port tree's migrateSharedStore cannot start
// before P2a lands storeRoot/sqliteStore) and compares every row read back.
//
// Bite: mutants run in a child process with the schema changed; each must go red.
//   no-operations  : the LU operationsByID child is removed        -> converter refuses
//   drop-division  : a division field (balance) is removed          -> converter refuses/differs
//   stray-property : fixture gets an unknown wallet property        -> converter refuses

const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { spawnSync } = require("node:child_process");
const test = require("node:test");

const MUTANT = process.env.PORT_CONV_MUTANT || "";

function ledgerEntry(id, accountKey, amount, balance) {
  // Shape of corpWalletState.buildLedgerEntry (corpWalletState.js, "function buildLedgerEntry").
  return {
    transactionID: 1764300000000 * 100 + id,
    transactionDate: "134100000000000000",
    referenceID: 1764300000000 * 100 + id,
    entryTypeID: 10,
    ownerID1: 98000001,
    ownerID2: 90000001,
    accountKey,
    amount,
    balance,
    description: "Corporation wallet balance change",
    currency: 1,
    sortValue: 1,
  };
}

function division(key, balance, extra = {}) {
  // Shape of corporationRuntimeState.buildDefaultWalletDivisions plus the ledger arrays.
  return {
    key,
    balance,
    journal: [ledgerEntry(key, key, 1250.5, balance)],
    transactions: [ledgerEntry(key + 100, key, -300, balance - 300)],
    marketTransactions: [],
    ...extra,
  };
}

function corporationWallet(corporationID, { operations = true, stray = false } = {}) {
  const divisions = {};
  for (let key = 1000; key <= 1006; key += 1) {
    divisions[String(key)] = division(key, key === 1000 ? 987654321.25 : (key - 1000) * 1000.1);
  }
  // A keyed adjustment receipt, as corpWalletState writes it (fingerprint + result).
  divisions["1000"].adjustmentReceipts = {
    "industry-install:42:wallet:debit": {
      fingerprint: "fp-1",
      result: { success: true, data: { delta: -300, accountKey: 1000 } },
    },
  };
  const wallet = {
    divisions,
    lpBalance: 0,
    billBalance: 0,
    authorityReceipts: [{
      commandID: "pcr-accept:98000001:90000001:bonus",
      commandType: "corporation.adjust-isk",
      committedAt: "2026-11-27T12:00:00.000Z",
      fingerprint: "fp-2",
      result: { success: true, data: { delta: -300, accountKey: 1000 } },
    }],
  };
  if (operations) {
    // Shape of corpWalletState.applyCorporationWalletOperation's `operation` object.
    wallet.operationsByID = {
      "lu-op-1": {
        operationID: "lu-op-1", fingerprint: "fp-op", kind: "adjustment", corporationID,
        accountKey: 1000, delta: 1250.5, balanceBefore: 100, balanceAfter: 1350.5, status: "applied",
        appliedAtMs: 1764300000000, referenceID: null, counterpartyID: 90000001,
        description: "Corporation wallet operation", journalTransactionID: 176430000000001,
      },
    };
  } else {
    wallet.operationsByID = {};
  }
  if (stray) wallet.luStrayProperty = 1;
  return { corporationID, wallet };
}

function characterWallet(characterID) {
  // walletAuthorityOwnerState.CHARACTER_FIELDS shape.
  return {
    characterID,
    balance: 5000000.75,
    aurBalance: 0,
    plexBalance: 3,
    balanceChange: 12.5,
    walletJournal: [ledgerEntry(7, 1000, 12.5, 5000000.75)],
    marketTransactions: [],
    plexVaultTransactions: [],
    walletOperationReceipts: [{ idempotencyKey: "k1", fingerprint: "f", result: { success: true } }],
    walletAuthorityReceipts: [],
  };
}

function fixtureRows(stray) {
  return [
    ["character:90000001", characterWallet(90000001)],
    ["character:90000002", characterWallet(90000002)],
    ["corporation:1000125", corporationWallet(1000125)], // NPC corporation
    ["corporation:98000001", corporationWallet(98000001, { stray })], // player corporation
    ["corporation:98000002", corporationWallet(98000002, { operations: false })], // empty operations map
  ];
}

function buildLegacyDb(Database, file, rows) {
  const db = new Database(file);
  db.exec("CREATE TABLE _migrations (table_name TEXT PRIMARY KEY, migrated_at TEXT NOT NULL)");
  db.exec('CREATE TABLE "walletAuthorityState" (key TEXT PRIMARY KEY, json TEXT NOT NULL)');
  const insert = db.prepare('INSERT INTO "walletAuthorityState"(key, json) VALUES (?, ?)');
  for (const [key, doc] of rows) insert.run(key, JSON.stringify(doc));
  db.close();
}

function applyMutant(mutant) {
  // Must run before walletSchema.js loads: it holds nestedRecordSchema by destructuring.
  if (mutant !== "no-operations" && mutant !== "drop-division") return;
  const nested = require("../src/gameStore/shared-schema/nestedRecordSql");
  const original = nested.nestedRecordSchema;
  nested.nestedRecordSchema = (view, roots, options) => {
    if (view === "walletAuthorityState") {
      const wallet = roots[1].node.children[0].node;
      if (mutant === "no-operations") {
        wallet.children = wallet.children.filter(child => child.property !== "operationsByID");
      } else {
        const divisions = wallet.children.find(child => child.property === "divisions");
        divisions.node.fields = divisions.node.fields.filter(([property]) => property !== "balance");
      }
    }
    return original(view, roots, options);
  };
}

// Child process entry: converts the fixture and prints a JSON verdict.
if (process.env.PORT_CONV_CHILD === "1") {
  const out = { ok: false };
  try {
    applyMutant(MUTANT);
    const Database = require("better-sqlite3");
    const { installRuntimeTable } = require("../src/gameStore/shared-schema/install");
    const dir = fs.mkdtempSync(path.join(process.env.PORT_CONV_TMP, "conv-"));
    const source = path.join(dir, "legacy.sqlite");
    const output = path.join(dir, "shared.sqlite");
    const rows = fixtureRows(MUTANT === "stray-property");
    buildLegacyDb(Database, source, rows);
    Promise.resolve().then(() => {
      // Same steps as migrateSharedStore.convertTable (stock migrateSharedStore.js, "function
      // convertTable"): read legacy rows, DROP, install the typed schema, insert key/json
      // (triggers validate and decompose), read the view back.
      const legacy = new Database(source, { readonly: true });
      const legacyRows = legacy.prepare('SELECT key, json FROM "walletAuthorityState" ORDER BY key').all();
      legacy.close();
      const db = new Database(output);
      db.pragma("foreign_keys = ON");
      installRuntimeTable(db, "walletAuthorityState", "walletSchema.js");
      const insert = db.prepare('INSERT INTO "walletAuthorityState"(key, json) VALUES (?, ?)');
      for (const row of legacyRows) {
        try { insert.run(row.key, row.json); } catch (error) {
          throw new Error(`Cannot convert walletAuthorityState[${row.key}]: ${error.message}`);
        }
      }
      const back = new Map(db.prepare('SELECT key, json FROM "walletAuthorityState" ORDER BY key').all()
        .map(row => [row.key, JSON.parse(row.json)]));
      db.close();
      out.rows = rows.length;
      out.equal = rows.every(([key, doc]) => {
        try { assert.deepStrictEqual(back.get(key), doc); return true; } catch (error) { out.diff = `${key}: ${error.message.slice(0, 200)}`; return false; }
      });
      out.ok = out.equal && back.size === rows.length;
      console.log(JSON.stringify(out));
    }).catch(error => { out.error = error.message.slice(0, 300); console.log(JSON.stringify(out)); });
  } catch (error) {
    out.error = error.message.slice(0, 300);
    console.log(JSON.stringify(out));
  }
} else {
  const tmp = process.env.PORT_CONV_TMP || fs.mkdtempSync(path.join(process.env.TMPDIR || os.tmpdir(), "portconv-"));

  function run(mutant) {
    const result = spawnSync(process.execPath, [__filename], {
      env: { ...process.env, PORT_CONV_CHILD: "1", PORT_CONV_MUTANT: mutant, PORT_CONV_TMP: tmp },
      encoding: "utf8",
    });
    const line = result.stdout.trim().split("\n").filter(Boolean).pop() || "{}";
    return JSON.parse(line);
  }

  test("LU wallet rows (chars, NPC corp, player corps with 7 divisions + operations) convert row for row", () => {
    const verdict = run("");
    assert.equal(verdict.error, undefined, verdict.error);
    assert.equal(verdict.rows, 5, "all five fixture rows converted");
    assert.equal(verdict.ok, true, verdict.diff || "rows differ after conversion");
  });

  test("bite: without the operationsByID child the converter refuses the LU corporation row", () => {
    const verdict = run("no-operations");
    assert.equal(verdict.ok, false);
    assert.match(verdict.error || verdict.diff || "", /corporation:|differs/);
  });

  test("bite: dropping the division balance field is caught", () => {
    const verdict = run("drop-division");
    assert.equal(verdict.ok, false);
    assert.ok(verdict.error || verdict.diff, "mutant must be refused or differ");
  });

  test("bite: an unknown wallet property is still refused (strictness kept)", () => {
    const verdict = run("stray-property");
    assert.equal(verdict.ok, false);
    assert.match(verdict.error || "", /Invalid corporation_wallets field or shape/);
  });
}
