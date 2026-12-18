"use strict";

const { isDeepStrictEqual: equal } = require("node:util");
const { invalidRecord, recordColumns, writeFields } = require("./recordSql");
const { commandFields, journalFields, marketFields, resultFields } = require("./walletSchema");
const { subtreeDigests } = require("./subtreeDigests");

const JOURNAL = "corporation_wallet_journal";
const MARKET = "corporation_market_transactions";
const TRANSACTIONS = "corporation_wallet_legacy_transactions";
const COMMANDS = "corporation_wallet_commands";
const ADJUSTMENTS = "corporation_wallet_adjustment_receipts";
const DIVISIONS = "corporation_wallet_divisions";
const DIVISION_FIELDS = [["key", "division_key", "int"], ["balance", "balance_cents", "cents"],
  ["journal", `${JOURNAL}_kind`, "array"], ["transactions", `${TRANSACTIONS}_kind`, "array"],
  ["marketTransactions", "corporation_market_transactions_kind", "array"],
  ["adjustmentReceipts", `${ADJUSTMENTS}_kind`, "object"],
  ["nodeGraphRewardReceipts", "corporation_wallet_nodegraph_receipts_kind", "object"]];
const statements = new WeakMap();

function prepare(db, sql) {
  if (!statements.has(db)) statements.set(db, new Map());
  const cache = statements.get(db);
  if (!cache.has(sql)) cache.set(sql, db.prepare(sql));
  return cache.get(sql);
}

function omit(record, ...keys) {
  const copy = { ...record };
  for (const key of keys) delete copy[key];
  return copy;
}

function arrayDelta(before = [], after, prepend) {
  if (!Array.isArray(before) || !Array.isArray(after) || after.length < 1 || after.length > before.length + 1) return null;
  const retained = after.length - 1;
  const dropped = before.length - retained;
  if (prepend ? !equal(before.slice(0, retained), after.slice(1))
    : !equal(before.slice(dropped), after.slice(0, retained))) return null;
  return { dropped, entry: prepend ? after[0] : after.at(-1) };
}

function typedRow(db, fields, document) {
  const json = JSON.stringify(document);
  if (json === undefined || prepare(db, `SELECT (${invalidRecord(fields, "@document")}) AS invalid`).get({ document: json }).invalid) return null;
  return json;
}

function insertTyped(db, table, keys, fields, values, json) {
  prepare(db, `INSERT INTO ${table} (${[...keys, ...recordColumns(fields)].join(", ")})
    SELECT ${keys.map(key => `@${key}`).join(", ")}, ${writeFields(fields, "@document")}`)
    .run({ ...Object.fromEntries(keys.map((key, index) => [key, values[index]])), document: json });
}

function saveArray(db, table, parent, delta, fields, json, prepend = false) {
  const order = prepend ? "DESC" : "ASC";
  if (delta.dropped) prepare(db, `DELETE FROM ${table} WHERE row_id IN
    (SELECT row_id FROM ${table} WHERE parent_id = ? ORDER BY ordinal ${order} LIMIT ?)`).run(parent, delta.dropped);
  const bounds = prepare(db, `SELECT min(ordinal) AS first, max(ordinal) AS last FROM ${table} WHERE parent_id = ?`).get(parent);
  let ordinal = (bounds.last ?? -1) + 1;
  if (prepend) {
    if (bounds.first === 0) {
      const offset = bounds.last + 1024;
      prepare(db, `UPDATE ${table} SET ordinal = ordinal + ? WHERE parent_id = ?`).run(offset, parent);
      ordinal = offset - 1;
    } else {
      ordinal = (bounds.first ?? 1024) - 1;
    }
  }
  insertTyped(db, table, ["parent_id", "ordinal"], fields, [parent, ordinal], json);
}

function newestCommandID(db, key) {
  return prepare(db, `SELECT command.command_id
    FROM corporation_wallet_owners AS owner
    JOIN corporation_wallets AS wallet ON wallet.parent_id = owner.row_id
    JOIN ${COMMANDS} AS command ON command.parent_id = wallet.row_id
    WHERE owner.legacy_key = ? ORDER BY command.ordinal LIMIT 1`).get(key)?.command_id;
}

function rowIDs(db, key, divisionKey) {
  return prepare(db, `SELECT wallet.row_id AS wallet, division.row_id AS division
    FROM corporation_wallet_owners AS owner JOIN corporation_wallets AS wallet ON wallet.parent_id = owner.row_id
    JOIN ${DIVISIONS} AS division ON division.parent_id = wallet.row_id
    WHERE owner.legacy_key = ? AND division.member_key = ?`).get(key, divisionKey);
}

function logTiming(phase, receipt, readStart, readEnd, applyStart, applyEnd) {
  if (applyEnd - readStart < 100) return;
  require("../../utils/logger").warn(`[WalletSqliteTiming] phase=${phase} commandID=${receipt.commandID}` +
    ` readMs=${(readEnd - readStart).toFixed(2)} compareMs=${(applyStart - readEnd).toFixed(2)}` +
    ` applyMs=${(applyEnd - applyStart).toFixed(2)}`);
}

// One market transaction appended to one division, as
// corpWalletState.applyAppendCorporationMarketTransaction writes it: that
// division's marketTransactions gains one entry, the oldest dropping at its cap,
// and one authority receipt is prepended. Every other part of the document,
// that division's balance and ledgers included, must be unchanged.
function tryWriteMarketTransaction(db, key, next, receipt) {
  if (typeof receipt.commandID !== "string" || receipt.result?.success !== true) return false;
  const divisionKey = String(receipt.result.data?.keyID);
  const division = next.wallet.divisions?.[divisionKey];
  if (!division) return false;
  if (newestCommandID(db, key) === receipt.commandID) return false;
  const readStart = performance.now();
  const saved = prepare(db, "SELECT json FROM walletAuthorityState WHERE key = ?").get(key);
  if (!saved) return false;
  const previous = JSON.parse(saved.json);
  const readEnd = performance.now();
  const oldWallet = previous.wallet;
  const prior = oldWallet?.divisions?.[divisionKey];
  if (!prior || !Array.isArray(oldWallet.authorityReceipts) || !Array.isArray(prior.marketTransactions) ||
      !equal(omit(previous, "wallet"), omit(next, "wallet")) ||
      !equal(omit(oldWallet, "divisions", "authorityReceipts"), omit(next.wallet, "divisions", "authorityReceipts")) ||
      !equal(omit(oldWallet.divisions, divisionKey), omit(next.wallet.divisions, divisionKey)) ||
      !equal(omit(prior, "marketTransactions"), omit(division, "marketTransactions"))) return false;
  const command = arrayDelta(oldWallet.authorityReceipts, next.wallet.authorityReceipts, true);
  const market = arrayDelta(prior.marketTransactions, division.marketTransactions, false);
  if (!command || !market) return false;
  const commandJson = typedRow(db, commandFields, command.entry);
  const marketJson = typedRow(db, marketFields, market.entry);
  if (!commandJson || !marketJson) return false;
  const ids = rowIDs(db, key, divisionKey);
  if (!ids) return false;

  const applyStart = performance.now();
  db.transaction(() => {
    saveArray(db, MARKET, ids.division, market, marketFields, marketJson);
    saveArray(db, COMMANDS, ids.wallet, command, commandFields, commandJson, true);
  })();
  logTiming("market-delta", receipt, readStart, readEnd, applyStart, performance.now());
  return true;
}

function tryWriteCorporationCharge(db, key, json) {
  if (!key.startsWith("corporation:")) return false;
  const next = JSON.parse(json);
  const receipt = next?.wallet?.authorityReceipts?.[0];
  if (receipt?.commandType === "corporation.append-market-transaction") return tryWriteMarketTransaction(db, key, next, receipt);
  // Any one ISK adjustment, credit or debit, with or without an adjustment
  // receipt: everything else in the document is compared below, and anything
  // that is not exactly this one charge falls back to the full write.
  if (receipt?.commandType !== "corporation.adjust-isk" ||
      typeof receipt.commandID !== "string" || !Number.isFinite(receipt.result?.data?.delta)) return false;
  const divisionKey = String(receipt.result.data.accountKey);
  const division = next.wallet.divisions?.[divisionKey];
  if (!division) return false;
  if (newestCommandID(db, key) === receipt.commandID) return false;
  const readStart = performance.now();
  const saved = prepare(db, "SELECT json FROM walletAuthorityState WHERE key = ?").get(key);
  if (!saved) return false;
  const previous = JSON.parse(saved.json);
  const readEnd = performance.now();
  const oldWallet = previous.wallet;
  const prior = oldWallet?.divisions?.[divisionKey];
  if (!prior || !Array.isArray(oldWallet.authorityReceipts) ||
      !equal(omit(previous, "wallet"), omit(next, "wallet")) ||
      !equal(omit(oldWallet, "divisions", "authorityReceipts"), omit(next.wallet, "divisions", "authorityReceipts")) ||
      !equal(omit(oldWallet.divisions, divisionKey), omit(next.wallet.divisions, divisionKey)) ||
      !equal(omit(prior, "balance", "journal", "transactions", "adjustmentReceipts"),
        omit(division, "balance", "journal", "transactions", "adjustmentReceipts"))) return false;
  // The adjustment receipt is keyed by the caller's idempotency key, which is
  // the command ID only when the caller made it so. A market fill keys each
  // leg by fill and leg under a random command ID. So the receipt is whichever
  // one key is new, and every older receipt must be unchanged.
  const adjustments = division.adjustmentReceipts;
  if (prior.adjustmentReceipts === null || Array.isArray(prior.adjustmentReceipts)) return false;
  const added = Object.keys(adjustments || {}).filter((name) => !Object.hasOwn(prior.adjustmentReceipts || {}, name));
  if (added.length > 1) return false;
  const receiptKey = added.length === 1 ? added[0] : null;
  const withReceipt = receiptKey !== null;
  if (!equal(prior.adjustmentReceipts || {}, withReceipt ? omit(adjustments, receiptKey) : adjustments || {})) return false;
  const command = arrayDelta(oldWallet.authorityReceipts, next.wallet.authorityReceipts, true);
  const journal = arrayDelta(prior.journal, division.journal, false);
  const transactions = arrayDelta(prior.transactions, division.transactions, false);
  if (!command || !journal || !transactions) return false;
  const commandJson = typedRow(db, commandFields, command.entry);
  const journalJson = typedRow(db, journalFields, journal.entry);
  const transactionJson = typedRow(db, journalFields, transactions.entry);
  const adjustmentJson = withReceipt ? typedRow(db, resultFields, adjustments[receiptKey]) : null;
  const divisionJson = typedRow(db, DIVISION_FIELDS, division);
  if (!commandJson || !journalJson || !transactionJson || (withReceipt && !adjustmentJson) || !divisionJson) return false;
  const ids = rowIDs(db, key, divisionKey);
  if (!ids) return false;

  const applyStart = performance.now();
  db.transaction(() => {
    prepare(db, `UPDATE ${DIVISIONS} SET (${recordColumns(DIVISION_FIELDS).join(", ")}) =
      (${writeFields(DIVISION_FIELDS, "@document")}) WHERE row_id = @id`).run({ document: divisionJson, id: ids.division });
    saveArray(db, JOURNAL, ids.division, journal, journalFields, journalJson);
    saveArray(db, TRANSACTIONS, ids.division, transactions, journalFields, transactionJson);
    if (withReceipt) {
      const order = prepare(db, `SELECT COALESCE(max(member_order), -1) + 1 AS next FROM ${ADJUSTMENTS} WHERE parent_id = ?`).get(ids.division).next;
      insertTyped(db, ADJUSTMENTS, ["parent_id", "member_key", "member_order"], resultFields,
        [ids.division, receiptKey, order], adjustmentJson);
    }
    saveArray(db, COMMANDS, ids.wallet, command, commandFields, commandJson, true);
    // LU seam (port 261126.2): this fast path replaces the normal save, so the row's saved digests (nestedRecordSql
    // change-aware corporation rows) must follow the rows it wrote, or a later save whose children equal the
    // pre-debit text would be judged unchanged and keep the debit's rows.
    prepare(db, "UPDATE corporation_wallet_owners SET subtree_digests = jsonb(?) WHERE legacy_key = ?")
      .run(subtreeDigests("walletAuthorityState", key, json), key);
  })();
  logTiming("charge-delta", receipt, readStart, readEnd, applyStart, performance.now());
  return true;
}

module.exports = { tryWriteCorporationCharge };