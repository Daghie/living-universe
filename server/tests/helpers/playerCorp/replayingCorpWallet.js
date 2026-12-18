"use strict";

// A fake corp wallet that answers as LU's wallet authority does in process
// mode (services/account/walletAuthorityReceiptState executeIdempotently): a
// command ID's first answer is kept and replayed, a refusal too
// (INSUFFICIENT_FUNDS for ever, whatever the balance says now). The whole
// payload is fingerprinted as LU does it (fingerprint(commandType, payload)
// over a key-sorted copy): corp, account key, amount and every wallet option,
// journal line, entry type and owners included. A reused ID with another
// payload is never executed again either: it replays the committed answer
// flagged fingerprintMismatch. Shared by the SRP payout, join bonus,
// reprocessing tax and multi-player corp tests.
//
// corp: balance by corporation; adjusts: every call, in order; seen: the
// command IDs that moved ISK; results: each command ID's first answer.
// Knobs, both off by default and each spent by one call:
//   throwNext      the call throws before anything happens (nothing moved);
//   loseNextAnswer the call is applied and its receipt kept, then it throws
//                  (a debit that landed with its answer lost).
// receipts: true gives corpWallet.receiptOf(corpID, commandID) -> { commandID,
// result } | null, a command ID's kept answer, as findOwnerReceipt reads it.

// walletAuthorityReceiptState's canonicalize: keys sorted at every level.
function canonicalize(value) {
  if (value === null || typeof value === "string" || typeof value === "boolean") return value;
  if (typeof value === "number") return Number.isFinite(value) ? value : String(value);
  if (typeof value === "bigint") return { $bigint: value.toString() };
  if (Array.isArray(value)) return value.map(canonicalize);
  if (value && typeof value === "object") {
    return Object.fromEntries(Object.keys(value).sort().map((key) => [key, canonicalize(value[key])]));
  }
  return String(value);
}

// The payload corpWalletState.adjustCorporationWalletDivisionBalanceAsync sends.
function fingerprintOf(corporationID, accountKey, delta, options) {
  return JSON.stringify(canonicalize({ commandType: "corporation.adjust-isk", payload: { corporationID, accountKey, delta, options } }));
}

function replayingCorpWallet({ corps = [], balance = 0, receipts = false } = {}) {
  const corp = {
    balance: Object.fromEntries(corps.map((id) => [id, balance])),
    adjusts: [],
    seen: new Set(),
    results: new Map(),
    loseNextAnswer: false,
    throwNext: false,
  };
  const corpWallet = {
    getBalance: (corporationID) => corp.balance[corporationID] || 0,
    adjust: async (corporationID, division, delta, options, metadata) => {
      const commandID = metadata.commandID;
      corp.adjusts.push({ corporationID, division, delta, description: options.description, commandID });
      if (corp.throwNext) {
        corp.throwNext = false;
        throw new Error("wallet unreachable");
      }
      const fingerprint = fingerprintOf(corporationID, division, delta, options || {});
      const prior = corp.results.get(commandID);
      if (prior) {
        return prior.fingerprint === fingerprint
          ? { ...prior.result, duplicate: true }
          : { ...prior.result, duplicate: true, fingerprintMismatch: true };
      }
      let result;
      if ((corp.balance[corporationID] || 0) + delta < 0) {
        result = { success: false, errorMsg: "INSUFFICIENT_FUNDS" };
      } else {
        corp.balance[corporationID] = (corp.balance[corporationID] || 0) + delta;
        corp.seen.add(commandID);
        result = { success: true, data: { delta } };
      }
      corp.results.set(commandID, { fingerprint, result });
      if (corp.loseNextAnswer) {
        corp.loseNextAnswer = false;
        throw new Error("socket closed after the write");
      }
      return { ...result };
    },
  };
  if (receipts) {
    corpWallet.receiptOf = (corporationID, commandID) => {
      const kept = corp.results.get(commandID);
      return kept ? { commandID, result: { ...kept.result } } : null;
    };
  }
  return { corp, corpWallet };
}

module.exports = { fingerprintOf, replayingCorpWallet };
