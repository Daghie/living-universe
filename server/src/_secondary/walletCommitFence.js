"use strict";

// LU's durability fences on stock's wallet. Stock saves the receipt and the balance together in one
// group every 2 s; LU saves each table on its own lane and answers success only once they are on disk.

// Wallet process, after a command's receipt is appended (walletAuthorityReceiptState
// executeIdempotently): receipt and balance are one table, one write. A hard kill after the reply but
// before the flush would lose the receipt, and a retried command would then find none and execute a
// second time. A failed flush leaves the outcome ambiguous (the command ran, durability is unknown),
// so it is the typed ambiguous answer, never a success the caller cannot rely on.
function assertCommandCommitted(ownerState) {
  const flushResult = ownerState.flushSync();
  if (flushResult && flushResult.success === true) return;
  const error = new Error(flushResult && flushResult.errorMsg || "Wallet authority commit flush failed");
  error.code = "WALLET_AUTHORITY_COMMIT_AMBIGUOUS";
  throw error;
}

const JOURNALLED_SOURCES = new Set([
  "contract-settlement", "campaign-redemption", "career-reward", "achievement-reward", "incursion-settlement",
]);

// Local execution (no wallet process): these journals may acknowledge a character's ISK leg at once,
// so the owner record and its permanent receipt must be on disk first; process execution already has
// that barrier inside the wallet owner. null = saved (or nothing to save), else the failed answer.
function localJournalLegFailure(result, metadata, walletProcessEnabled) {
  if (!result?.success || walletProcessEnabled || !JOURNALLED_SOURCES.has(metadata.source)) return null;
  const committed = require("../gameStore").flushTableSync("characters");
  if (committed?.success) return null;
  return committed || { success: false, errorMsg: "CONTRACT_WALLET_FLUSH_FAILED" };
}

module.exports = { assertCommandCommitted, localJournalLegFailure };
