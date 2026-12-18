"use strict";

// The game's in-memory copy of the wallet process's records (walletAuthorityState): every
// character and corporation the wallet knows, with its balances and receipts. The wallet process
// sends the whole table when it starts and each owner record a command changed, before that
// command's reply, so the copy is current whenever a reply arrives. Game code reads wallet records
// from here; nothing reads the wallet's saved table.

let records = new Map();

function cloneValue(value) {
  return value === undefined || value === null ? value : structuredClone(value);
}

function normalizeEntries(entries) {
  return (Array.isArray(entries) ? entries : [])
    .filter((entry) => entry && typeof entry.key === "string" && entry.key && entry.record)
    .map((entry) => [entry.key, cloneValue(entry.record)]);
}

// The wallet process's whole table, at its start.
function replaceAll(entries) {
  records = new Map(normalizeEntries(entries));
}

// The owner records a command changed.
function apply(entries) {
  for (const [key, record] of normalizeEntries(entries)) records.set(key, record);
}

function has(key) {
  return records.has(String(key));
}

// The same answer shape as the store's read(): "/" is the whole table, "/<key>/..." a path in one
// record.
function read(pathText = "/") {
  const segments = String(pathText || "/").split("/").filter(Boolean);
  if (segments.length === 0) {
    return { success: true, errorMsg: null, data: Object.fromEntries([...records].map(([key, record]) => [key, cloneValue(record)])) };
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
    : { success: true, errorMsg: null, data: cloneValue(current) };
}

function resetForTests() {
  records = new Map();
}

module.exports = { apply, has, read, replaceAll, resetForTests };
