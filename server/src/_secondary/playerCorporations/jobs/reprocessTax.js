"use strict";

// The corp pays the reprocessing tax (reprocessing plan R-3).
//
// eve.js always debits the reprocessing tax from the reprocessing character's
// wallet (reprocessItems checks the character's balance, settlement debits
// it). For a Dynamic Corp member that is the mod's member wallet. The corp
// should carry that cost, so just before eve.js reprocesses, the corp master
// wallet pays the member exactly the quoted tax; eve.js then takes it back
// and the member ends where it started. Both sides are keyed, so a restart or
// retry never pays twice. fund() is idempotent per key and attempt; reverse()
// takes the funding back when nothing was reprocessed after all.
//
// The wallet authority replays a command ID's first answer, a refusal too, so
// a funding the corp could not pay is tried again under a new command ID:
// attempt 0 debits under <key>:fund (an intent saved before attempts keeps
// it), attempt n under <key>:fund:<n> (playerCorpPrograms attemptCommandID).
// The caller counts the attempt after a refusal for want of ISK (noFunds);
// the member credit stays <key>:fund, once per key.

const { attemptCommandID } = require("../playerCorpPrograms");

const CORP_WALLET_KEY = 1000;
const PLAYER_DONATION_ENTRY_TYPE = 10;

function toPositiveInt(value, fallback = 0) {
  const numeric = Math.trunc(Number(value) || 0);
  return numeric > 0 ? numeric : fallback;
}

function roundIsk(value) {
  return Math.round((Number(value) || 0) * 100) / 100;
}

function createReprocessTax(deps = {}) {
  const { corpWallet, wallets } = deps;
  const log = deps.log || null;
  // Which corp wallet funds the tax and takes it back (jobs/walletLayout); without it, the master wallet as before.
  const walletKey = (corpID) => (deps.walletLayout ? deps.walletLayout.keyFor(corpID, "reprocessTax") : CORP_WALLET_KEY);
  if (!corpWallet || typeof corpWallet.adjust !== "function") throw new TypeError("createReprocessTax requires corpWallet");
  if (!wallets || typeof wallets.post !== "function") throw new TypeError("createReprocessTax requires wallets");
  // V-9, optional: lib/market/costLedger. A funded tax is recorded there under
  // its key (a reversal under "<key>:reverse", negative); sale: the run was
  // the sale pipeline's.
  const costLedger = deps.costLedger && typeof deps.costLedger.record === "function" ? deps.costLedger : null;
  const recordCost = (corpID, entry) => {
    if (!costLedger) return;
    try {
      costLedger.record(corpID, { kind: "reprocessTax", ...entry });
    } catch (_) {
      // a cost not recorded never undoes a payment
    }
  };

  // Corp master wallet -> member. Resolves { success } or { success: false, errorMsg }.
  async function fund({ corporationID, memberID, key, amount, what = "reprocessing tax", attempt = 0, sale = false }) {
    const corpID = toPositiveInt(corporationID, 0);
    const member = toPositiveInt(memberID, 0);
    const isk = roundIsk(amount);
    if (!(isk > 0)) return { success: true, funded: 0 };
    let debited;
    try {
      debited = await corpWallet.adjust(corpID, walletKey(corpID), -isk, {
        description: `Reprocessing tax paid for the member: ${what}`,
        entryTypeID: PLAYER_DONATION_ENTRY_TYPE,
        ownerID1: corpID,
        ownerID2: member,
        referenceID: member,
      }, { commandID: attemptCommandID(`${key}:fund`, attempt), source: "player-corp-reprocess-tax" });
    } catch (error) {
      // The debit may have landed before the throw: the caller retries under this key. The fixed 'unsure' text is what the boot
      // pin 'wallet/scheduler non-ok outcome handled' looks for after a non-ok wallet outcome; the amount prints whole (display only).
      if (log) log.warn(`[jobs] fund move of ${Math.round(isk)} ISK unsure: ${error.message} (reprocessing tax, retried under ${attemptCommandID(`${key}:fund`, attempt)})`);
      return { success: false, errorMsg: "REPROCESSING_TAX_UNFUNDED", message: error.message, corpMayBeDebited: true };
    }
    if (!debited || !debited.success) {
      // noFunds: refused for want of ISK, definite even when replayed; the
      // caller's next try takes the next attempt. A definite refusal (noFunds, or a corporation that does not exist) moved nothing and
      // is never 'unsure'; any other answer may have committed: the fixed text (whole ISK display only).
      const noFunds = Boolean(debited && debited.errorMsg === "INSUFFICIENT_FUNDS");
      const definite = noFunds || Boolean(debited && debited.errorMsg === "CORPORATION_NOT_FOUND");
      // A command ID the authority cannot execute (a collision, a fingerprint
      // mismatch) replays a receipt already stored under it, which may hold a
      // success: hand its result to the caller so the park line says what is
      // actually stored, and never call this key one that moved nothing.
      const poisoned = Boolean(debited && (debited.fingerprintMismatch === true || debited.errorMsg === "IDEMPOTENCY_KEY_REUSED"));
      if (log && !definite) log.warn(`[jobs] fund move of ${Math.round(isk)} ISK unsure: ${(debited && debited.errorMsg) || "no answer"} (reprocessing tax, retried under ${attemptCommandID(`${key}:fund`, attempt)})`);
      let receipt = null;
      if (poisoned && typeof corpWallet.receiptOf === "function") {
        try {
          const found = corpWallet.receiptOf(corpID, attemptCommandID(`${key}:fund`, attempt));
          receipt = found && found.result !== undefined ? { result: found.result } : null;
        } catch (_) {
          receipt = null;
        }
      }
      // Any answer but a definite refusal may have committed: the caller keeps
      // the intent and retries under this key (a passing outage as long as it
      // lasts, a poisoned key up to its cap).
      return {
        success: false, errorMsg: "REPROCESSING_TAX_UNFUNDED", message: (debited && debited.errorMsg) || "",
        noFunds, corpMayBeDebited: !definite, poisoned, receipt,
      };
    }
    const paid = wallets.post({ characterID: member, key: `${key}:fund`, amount: isk, reason: `Reprocessing tax funded by the corp: ${what}` });
    if (!paid || !paid.success) {
      // The corp has paid: a retry under this key credits the member only.
      return { success: false, errorMsg: (paid && paid.errorMsg) || "REPROCESSING_TAX_UNFUNDED", corpMayBeDebited: true };
    }
    recordCost(corpID, { key: String(key), isk, sale: Boolean(sale) });
    return { success: true, funded: isk };
  }

  // Member -> corp master wallet: undoes fund() when nothing was reprocessed.
  async function reverse({ corporationID, memberID, key, amount, what = "reprocessing tax", sale = false }) {
    const corpID = toPositiveInt(corporationID, 0);
    const member = toPositiveInt(memberID, 0);
    const isk = roundIsk(amount);
    if (!(isk > 0)) return { success: true, reversed: 0 };
    const taken = wallets.post({ characterID: member, key: `${key}:reverse`, amount: -isk, reason: `Reprocessing tax returned to the corp: ${what}` });
    if (!taken || !taken.success) return { success: false, errorMsg: (taken && taken.errorMsg) || "REPROCESSING_TAX_REVERSAL_FAILED" };
    let credited;
    try {
      credited = await corpWallet.adjust(corpID, walletKey(corpID), isk, {
        description: `Reprocessing tax returned by the member: ${what}`,
        entryTypeID: PLAYER_DONATION_ENTRY_TYPE,
        ownerID1: member,
        ownerID2: corpID,
        referenceID: member,
      }, { commandID: `${key}:reverse`, source: "player-corp-reprocess-tax" });
    } catch (error) {
      // Unknown whether the credit landed: nothing is undone, so no ISK is
      // made twice. The caller retries under this key (both sides dedupe).
      // The fixed 'unsure' text is the boot pin's; the amount prints whole (display only).
      if (log) log.warn(`[jobs] fund move of ${Math.round(isk)} ISK unsure: ${error.message} (reprocessing tax reversal, retried under ${key}:reverse)`);
      return { success: false, errorMsg: "REPROCESSING_TAX_REVERSAL_FAILED", message: error.message, retry: true };
    }
    if (!credited || !credited.success) {
      // The key itself is unusable (the authority replays its first answer, or
      // refuses the command as a different one): retrying under it cannot
      // succeed, so only these answers count toward the caller's park cap.
      const poisoned = Boolean(credited && (credited.fingerprintMismatch === true || credited.errorMsg === "IDEMPOTENCY_KEY_REUSED"));
      // Any other non-answer (uncertain, pending, busy, timed out, none) may be
      // a passing outage: nothing is undone (the member would keep ISK the corp
      // also got), the caller retries under this key but never counts it.
      const definite = Boolean(credited && !credited.uncertain && !credited.pending && !credited.busy && !credited.timedOut && !poisoned);
      if (!definite) {
        if (log) log.warn(`[jobs] fund move of ${Math.round(isk)} ISK unsure: ${(credited && credited.errorMsg) || "no answer"} (reprocessing tax reversal, retried under ${key}:reverse)`);
        // A poisoned answer replays a receipt already stored under this key:
        // hand its result to the caller so the park line says what is actually
        // stored (it may hold a success) instead of guessing.
        let receipt = null;
        if (poisoned && typeof corpWallet.receiptOf === "function") {
          try {
            const found = corpWallet.receiptOf(corpID, `${key}:reverse`);
            receipt = found && found.result !== undefined ? { result: found.result } : null;
          } catch (_) {
            receipt = null;
          }
        }
        // The member debit above succeeded (idempotent per key): when the corp
        // credit is the leg that did not land, that is what the caller says.
        return { success: false, errorMsg: "REPROCESSING_TAX_REVERSAL_FAILED", retry: true, poisoned, memberMoved: isk, receipt };
      }
      // The corp refused it: the member keeps the ISK rather than it vanishing.
      wallets.post({ characterID: member, key: `${key}:reverse-undo`, amount: isk, reason: `Reprocessing tax return undone: ${what}` });
      return { success: false, errorMsg: (credited && credited.errorMsg) || "REPROCESSING_TAX_REVERSAL_FAILED" };
    }
    recordCost(toPositiveInt(corporationID, 0), { key: `${key}:reverse`, isk: -isk, sale: Boolean(sale) });
    return { success: true, reversed: isk };
  }

  return Object.freeze({ fund, reverse });
}

module.exports = { createReprocessTax };
