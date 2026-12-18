"use strict";

// Corporation wallet adjustment receipts shaped as corpWalletState writes them,
// for the corpWalletReceiptTrim tests.

const DAY_MS = 24 * 60 * 60 * 1000;
const FILETIME_UNIX_EPOCH = 116444736000000000n;

function filetime(ms) {
  return String(BigInt(Math.trunc(ms)) * 10000n + FILETIME_UNIX_EPOCH);
}

// One receipt dated `ms` (null: a zero-delta adjustment, which has no journal entry).
function receipt(ms, n = 0) {
  return {
    fingerprint: `fp-${n}`,
    result: {
      success: true,
      data: { balance: n, delta: 1, journalEntry: ms === null ? null : { transactionDate: filetime(ms) } },
    },
  };
}

// count receipts, oldest first, spaced stepMs apart, ending at endMs.
function receiptMap(count, endMs, stepMs = 60_000, prefix = "k") {
  const map = {};
  for (let n = 0; n < count; n += 1) map[`${prefix}${n}`] = receipt(endMs - (count - 1 - n) * stepMs, n);
  return map;
}

module.exports = { DAY_MS, filetime, receipt, receiptMap };
