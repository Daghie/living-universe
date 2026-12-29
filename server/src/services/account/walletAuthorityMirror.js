"use strict";

// The game's in-memory copy of the wallet process's records (walletAuthorityState): every
// character and corporation the wallet knows, with its balances and receipts. The wallet process
// sends the whole table when it starts and each owner record a command changed, before that
// command's reply, so the copy is current whenever a reply arrives. Game code reads wallet records
// from here; nothing reads the wallet's saved table.
//
// Each record is copied once, when it arrives, and that copy is deep-frozen. Reads hand back the
// frozen record, or the frozen part of it at a path, without copying it: a read-only caller pays
// nothing, and a caller that changes a record copies it first (walletAuthorityOwnerState's
// getCharacterRecord and getCorporationRuntime do). The object a sender passed in is never frozen
// or changed. A newer record replaces the stored one and never changes a record handed out
// earlier, which stays frozen and as it was.
//
// The copy also keeps an index of each owner's authority receipts by payment ID (commandID), so
// the receipt ledger's questions in the game process (walletAuthorityReceiptState's
// findOwnerReceipt and isOwnerReceiptListSaturated) are answered without walking or copying a
// whole record. The index is built over the stored frozen records, so it copies nothing when a
// record arrives. The whole table rebuilds it from scratch; an owner's changed record replaces
// that owner's entries whole, so receipts dropped at the ledger's cap leave the index with them.
//
// A corporation record reaches the copy without its divisions' adjustment receipts
// (gameCopyRecord). They are corpWalletState's idempotency keys for adjustments such as corporation
// tax, one per adjustment and never pruned, so a busy corporation's record grows by megabytes; and
// no game reader uses them. An adjustment checks them in the wallet process, which owns the table.
// The game asks only about authority receipts (the receipt index), walks only the authority
// receipt lists (the startup sequence watermarks) and checks only whether a record is there (the
// seed check). Its balances come from walletAuthorityProjection, which leaves them out too.

const path = require("node:path");

const { deepFreeze } = require(path.join(__dirname, "../../common/frozenIntern"));

let records = new Map();
// Owner key -> { count, byCommandID }. count is the receipt list's length, every slot included, as
// the ledger's "list is full" check counts it; byCommandID holds the first receipt of each payment
// ID, as the ledger's lookup (.find) does. An owner with no receipt list has no entry.
let receiptIndex = new Map();

// Where an owner's receipts sit, by the kind of its key. The receipt ledger
// (walletAuthorityReceiptState.js) writes them there, and other code reads the same fields: the
// startup sequence watermarks (settlementSequenceWatermark.js, missionRewardSettlementRecovery.js),
// the wallet process's corporation projection (which leaves them out), the game store's wallet
// schemas and the mission reward settlement test fixture. Moving them changes all of these.
function receiptListOf(key, record) {
  if (key.startsWith("character:")) {
    return record.walletAuthorityReceipts;
  }
  if (key.startsWith("corporation:")) {
    return record.wallet && record.wallet.authorityReceipts;
  }
  return undefined;
}

function indexOwner(key, record) {
  const receipts = receiptListOf(key, record);
  if (!Array.isArray(receipts)) {
    receiptIndex.delete(key);
    return;
  }
  const byCommandID = new Map();
  for (const candidate of receipts) {
    // Stored IDs are taken as they are: only the question is trimmed, as in the ledger's lookup.
    if (candidate && typeof candidate.commandID === "string" && !byCommandID.has(candidate.commandID)) {
      byCommandID.set(candidate.commandID, candidate);
    }
  }
  receiptIndex.set(key, { count: receipts.length, byCommandID });
}

// The record as the game's copy holds it: a corporation's divisions without their adjustment
// receipts, every other record as it is. A record with none to leave out comes back itself;
// otherwise a new record shares every other value with the one passed in, which is not changed.
// The wallet process sends records through this, so the receipts never cross to the game, and the
// copy applies it again to whatever it is sent.
function gameCopyRecord(key, record) {
  const wallet = String(key).startsWith("corporation:") && record ? record.wallet : null;
  const divisions = wallet && wallet.divisions;
  if (!divisions || typeof divisions !== "object" || Array.isArray(divisions)) {
    return record;
  }
  let dropped = false;
  const keptDivisions = {};
  for (const [divisionKey, division] of Object.entries(divisions)) {
    if (division && typeof division === "object" && Object.hasOwn(division, "adjustmentReceipts")) {
      const { adjustmentReceipts: _dropped, ...kept } = division;
      keptDivisions[divisionKey] = kept;
      dropped = true;
    } else {
      keptDivisions[divisionKey] = division;
    }
  }
  return dropped ? { ...record, wallet: { ...wallet, divisions: keptDivisions } } : record;
}

function normalizeEntries(entries) {
  return (Array.isArray(entries) ? entries : [])
    .filter((entry) => entry && typeof entry.key === "string" && entry.key && entry.record)
    .map((entry) => [entry.key, deepFreeze(structuredClone(gameCopyRecord(entry.key, entry.record)))]);
}

// The wallet process's whole table, at its start.
function replaceAll(entries) {
  records = new Map(normalizeEntries(entries));
  receiptIndex = new Map();
  for (const [key, record] of records) indexOwner(key, record);
}

// The owner records a command changed.
function apply(entries) {
  for (const [key, record] of normalizeEntries(entries)) {
    records.set(key, record);
    indexOwner(key, record);
  }
}

function has(key) {
  return records.has(String(key));
}

// The same answer shape as the store's read(): "/" is the whole table, "/<key>/..." a path in one
// record. The data is the stored frozen value itself, not a copy; for "/" it is a new table object
// holding the stored records.
function read(pathText = "/") {
  const segments = String(pathText || "/").split("/").filter(Boolean);
  if (segments.length === 0) {
    return { success: true, errorMsg: null, data: Object.fromEntries(records) };
  }
  let current = records.get(segments[0]);
  for (const segment of segments.slice(1)) {
    if (current === null || typeof current !== "object" || !(segment in current)) {
      current = undefined;
      break;
    }
    current = current[segment];
  }
  return current === undefined
    ? { success: false, errorMsg: "ENTRY_NOT_FOUND", data: null }
    : { success: true, errorMsg: null, data: current };
}

// The receipt a payment ID left for an owner: the caller's own copy, or null for an unknown owner,
// an empty payment ID or no match. The payment ID is trimmed; the receipt's fingerprint is not
// compared.
function findReceipt(key, commandID) {
  const normalizedCommandID = String(commandID || "").trim();
  const entry = receiptIndex.get(String(key));
  const found = normalizedCommandID && entry ? entry.byCommandID.get(normalizedCommandID) : undefined;
  return found ? structuredClone(found) : null;
}

// How many receipts an owner holds; 0 for an unknown owner or one with no receipt list.
function receiptCount(key) {
  const entry = receiptIndex.get(String(key));
  return entry ? entry.count : 0;
}

function resetForTests() {
  records = new Map();
  receiptIndex = new Map();
}

module.exports = { apply, findReceipt, gameCopyRecord, has, read, receiptCount, replaceAll, resetForTests };
