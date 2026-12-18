"use strict";

// b31 save-fence P3b core (R18 B1-B5, VERDICT-CODE 23 Nov). The stock ledger's bounded custody ops stage their fence as a
// queued journal handoff (ledger.stageFences -> staged = { pending, table, epoch }) instead of waiting for the save. This
// module is the ONE owed mark per table those ops leave behind, and the rule for who may act while it is owed:
//   B1  a failed batch never reads durable (the store re-dirties its rows), so a stuck mark is caught by AGE: older than
//       maxAgeMs it is dropped and the caller goes back to the synchronous fence (class S), one WARN per episode.
//   B3  later ops stack on the mark: epoch = newest mark, sinceMs = the OLDEST unsaved op. While owed, admission goes through
//       the checkpoint-budget token + ticket fairness, per CALLER TYPE (port name, no note(): the key is `type|`): per pass one
//       type holds the token (every repeat ask of that type passes) and one ticketed type redeems; every other type is refused
//       and gets a ticket, so a caller always last in tick order is admitted within a few ticks (not starved). Refusal =
//       the retryable D-1 error (nothing staged, keep the intent, replay under the same token).
//       The budget MUST be a dedicated instance (persist = () => true, its own beginTick/endTick), never the LU runtime's:
//       that one persists on a pass and steals pilots' token (R19 L1-1). Outside a pass (budget not begun) every ask is
//       admitted (R19 L1-3: unlimited stacking off the tick path, as the budget defines it).
//   B5  disabled (EVEJS_STOCK_CUSTODY_BOUNDED=0) -> nothing is ever staged, every caller fences synchronously as before;
//       drop() at shutdown hands the owed state back so the ledger fences synchronously before the store's final flush.
// Pure: the epoch reads, the clock, the budget and the log are injected.

const { refusedError } = require("./persistencePending");

const DEFAULT_MAX_AGE_MS = 15_000;

function createStockOwedMark({ getEpoch, nowMs = () => Date.now(), maxAgeMs = DEFAULT_MAX_AGE_MS, enabled = true, budget = null, log = null }) {
  let owed = null; // { epoch, sinceMs }
  let warned = false;

  // staged: what ledger.stageFences answered. Only a pending one leaves a mark.
  function stage(staged, at = nowMs()) {
    if (!enabled || !staged || staged.pending !== true) return false;
    if (owed) owed.epoch = Math.max(owed.epoch, Number(staged.epoch) || 0);
    else owed = { epoch: Number(staged.epoch) || 0, sinceMs: at };
    return true;
  }

  // callerType: the port name for the ticket fairness ("stock.deployment", "stock.faction", ...).
  // options.stack === false: a READER (R19 L2-1). It may only learn whether the mark is owed: it never takes the budget's
  // token/ticket (those belong to the stacking ops) and is never admitted while the mark is owed.
  function check(callerType, at = nowMs(), { stack = true } = {}) {
    if (!owed) return { outcome: "ok" };
    if (getEpoch() > owed.epoch) { owed = null; warned = false; return { outcome: "ok" }; }
    if (at - owed.sinceMs > maxAgeMs) {
      const ageMs = at - owed.sinceMs;
      owed = null;
      if (!warned) {
        warned = true;
        log?.warn?.(`[StockCustody] owed fence stuck ${ageMs} ms, back to synchronous fences`);
      }
      return { outcome: "sync", reason: "owed-too-long", ageMs };
    }
    if (stack !== false && budget && budget.checkpoint(String(callerType), at) === true) return { outcome: "ok", stacked: true };
    return { outcome: "refuse", error: refusedError() };
  }

  function drop() {
    const was = owed !== null;
    owed = null;
    warned = false;
    return was;
  }

  return { stage, check, drop, isEnabled: () => enabled === true, owed: () => (owed ? { ...owed } : null) };
}

module.exports = { createStockOwedMark, DEFAULT_MAX_AGE_MS };
