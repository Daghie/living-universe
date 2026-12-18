"use strict";

const database = require("../../gameStore");
const { currentFileTime } = require("../_shared/serviceHelpers");

const RETENTION_TICKS = 30n * 24n * 60n * 60n * 10000000n;

function isOlderThan(entry, cutoff) {
  const date = entry?.transactionDate;
  const exactDate = typeof date === "bigint" || Number.isSafeInteger(date) ||
    (typeof date === "string" && /^\d+$/.test(date));
  if (!exactDate) {
    return false;
  }
  const fileTime = BigInt(date);
  return fileTime > 0n && fileTime < cutoff;
}

function readTable(table) {
  const result = database.read(table, "/");
  if (!result.success) {
    throw new Error(`Could not read ${table} for wallet startup cleanup: ${result.errorMsg}`);
  }
  return result.data;
}

function pruneWallet(table, path, wallet, cutoff) {
  const prior = wallet?.marketTransactions;
  if (!Array.isArray(prior) || prior.length === 0) {
    return 0;
  }
  const retained = prior.filter((entry) => !isOlderThan(entry, cutoff));
  const removed = prior.length - retained.length;
  if (removed > 0) {
    const write = database.write(table, `${path}/marketTransactions`, retained);
    if (!write.success) {
      throw new Error(`Could not prune ${table}${path} wallet market history: ${write.errorMsg}`);
    }
  }
  return removed;
}

function pruneCorporationWallet(table, path, wallet, cutoff) {
  let removed = 0;
  for (const [divisionKey, division] of Object.entries(wallet?.divisions || {})) {
    removed += pruneWallet(table, `${path}/wallet/divisions/${divisionKey}`, division, cutoff);
  }
  return removed;
}

// The world owns legacy wallet fields, including the records the wallet owner
// may still use to seed an uninitialized account or corporation division.
function pruneLegacyMarketTransactions(now = currentFileTime()) {
  const cutoff = now - RETENTION_TICKS;
  let removed = 0;
  for (const [key, character] of Object.entries(readTable("characters"))) {
    removed += pruneWallet("characters", `/${key}`, character, cutoff);
  }
  const corporations = readTable("corporationRuntime").corporations || {};
  for (const [key, corporation] of Object.entries(corporations)) {
    removed += pruneCorporationWallet("corporationRuntime", `/corporations/${key}`, corporation?.wallet, cutoff);
  }
  return removed;
}

function pruneOwnedMarketTransactions() {
  const cutoff = currentFileTime() - RETENTION_TICKS;
  const table = "walletAuthorityState";
  let removed = 0;
  for (const [key, owner] of Object.entries(readTable(table))) {
    if (key.startsWith("character:")) {
      removed += pruneWallet(table, `/${key}`, owner, cutoff);
    } else if (key.startsWith("corporation:")) {
      removed += pruneCorporationWallet(table, `/${key}`, owner?.wallet, cutoff);
    }
  }
  if (removed > 0) {
    const flush = database.flushTableSync(table);
    if (!flush.success) {
      throw new Error(`Could not commit wallet startup cleanup: ${flush.errorMsg}`);
    }
  }
  return removed;
}

module.exports = { pruneLegacyMarketTransactions, pruneOwnedMarketTransactions };
