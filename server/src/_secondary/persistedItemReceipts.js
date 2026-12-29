"use strict";

// LU's reads of the item receipt ledger as it is ON DISK: no migration, no cache walk, no durability
// fence. Hooked into services/inventory/itemStore.js, which owns the table and the key rules.

const { isDeepStrictEqual } = require("node:util");

const ITEMS_TABLE = "items";
const LEDGER_KEY = "__evejsInventoryGrantReceipts"; // itemStore IDEMPOTENT_GRANT_RECEIPTS_KEY
const SHIP_CATEGORY_ID = 6;

function readRow(repo, storageKey) {
  return repo.readPersisted(ITEMS_TABLE, `/${LEDGER_KEY}/${storageKey}`);
}

function readPersistedReceipt(repo, key, storageKey) {
  if (!key || !storageKey) {
    return { success: false, durable: false, ambiguous: true, errorMsg: "INVALID_PERSISTED_RECEIPT_LOOKUP", data: null };
  }
  const selected = readRow(repo, storageKey);
  if (!selected || selected.success !== true) {
    if (selected && selected.errorMsg === "ENTRY_NOT_FOUND") return { success: true, found: false, durable: false, ambiguous: false, data: null };
    return { success: false, durable: false, ambiguous: true, errorMsg: selected && selected.errorMsg || "READ_ERROR", data: null };
  }
  const value = selected.data;
  if (!value || typeof value !== "object" || Array.isArray(value) || value.receiptKey !== key) {
    return { success: false, found: true, durable: false, ambiguous: true, errorMsg: "INVALID_PERSISTED_RECEIPT", data: null };
  }
  // readPersisted already returns a detached selected SQL value.
  return { success: true, found: true, durable: true, ambiguous: false, data: value };
}

// Historical proof remains readable after docking, another scene transfer or destruction.
function readShipSpaceMoveReceipt(repo, expected, key, storageKey) {
  const stored = readRow(repo, storageKey);
  if (stored?.errorMsg === "ENTRY_NOT_FOUND") return { success: true, found: false, data: null };
  if (!stored?.success) return stored || { success: false, errorMsg: "SHIP_SPACE_MOVE_RECEIPT_READ_FAILED" };
  const receipt = stored.data;
  if (!receipt) return { success: true, found: false, data: null };
  const item = receipt.resultData?.item, previous = receipt.resultData?.previousData;
  if (receipt.schemaVersion !== 3 || receipt.state !== "completed" || receipt.receiptKey !== key ||
      !Number.isSafeInteger(receipt.completedAtMs) || receipt.completedAtMs <= 0 ||
      receipt.operation !== "move-ship-to-space" || !isDeepStrictEqual(receipt.fingerprint, expected) ||
      receipt.metadata?.shipSpaceMove?.version !== 1 || receipt.metadata.shipSpaceMove.kind !== "stargate-jump" ||
      Number(item?.itemID) !== expected.shipID || Number(item?.ownerID) !== expected.characterID ||
      Number(item?.categoryID) !== SHIP_CATEGORY_ID || Number(item?.flagID) !== 0 ||
      Number(item?.locationID) !== expected.destinationSystemID || Number(item?.spaceState?.systemID) !== expected.destinationSystemID ||
      Number(previous?.itemID) !== expected.shipID || Number(previous?.ownerID) !== expected.characterID ||
      Number(previous?.flagID) !== 0 || Number(previous?.locationID) !== expected.sourceSystemID ||
      Number(previous?.spaceState?.systemID) !== expected.sourceSystemID)
    return { success: false, errorMsg: "SHIP_SPACE_MOVE_RECEIPT_CONFLICT" };
  return { success: true, found: true, durable: true, data: structuredClone(receipt) };
}

module.exports = { readPersistedReceipt, readShipSpaceMoveReceipt };
