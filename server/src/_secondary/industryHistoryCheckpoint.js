"use strict";

// A completion spans job, total and meta rows. A failed staging write must not
// reach the outbox as a partial batch. The native outbox/SQLite transaction owns
// crash recovery once the complete staged batch is handed off.
//
// IND-S3 (1.0.1): history is display data. When a save fails and `stripHistory`
// is given, the same save is retried at once as a full rewrite WITHOUT the
// history rows, so a history row that cannot be written never holds the whole
// economy save. The history is logged once as deferred, stays in memory, and
// every later save tries it again (as a full rewrite, since the dirty ids of
// the deferred save are spent). A fault that survives the stripped retry is not
// a history fault (disk, store): the flush is held exactly as before.
function createIndustryHistoryCheckpoint({ writeState, suspend, resume, stripHistory = null, log = null }) {
  let incomplete = false;
  let deferred = false;
  const say = line => { try { log?.(line); } catch { /* a log fault never fails a save */ } };
  const landed = () => { if (incomplete) { resume(); incomplete = false; } };
  return function checkpoint(state, options, legacyPath) {
    const retryOptions = incomplete || deferred ? { ...options, fullRewrite: true } : options;
    const result = writeState(state, retryOptions, legacyPath);
    // A refusal that wrote nothing (a save torn between two row layouts) left no partial batch to guard.
    if (result?.torn === true) return result;
    if (result?.success) {
      landed();
      if (deferred) {
        deferred = false;
        say("INDUSTRY_HISTORY_WRITE_RESTORED: industry history rows are saved again.");
      }
      return result;
    }
    // Nothing to strip (stripHistory answers null) means history cannot be the fault: hold as before.
    const withoutHistory = typeof stripHistory === "function" ? stripHistory(state) : null;
    if (withoutHistory) {
      const stripped = writeState(withoutHistory, { ...options, fullRewrite: true }, legacyPath);
      if (stripped?.success) {
        landed();
        if (!deferred) {
          deferred = true;
          say("INDUSTRY_HISTORY_WRITE_DEFERRED: industry history rows could not be written; " +
            "the economy saved without them and will retry them on the next save.");
        }
        return stripped;
      }
    }
    suspend("INDUSTRY_HISTORY_CHECKPOINT_INCOMPLETE");
    incomplete = true;
    return result;
  };
}

module.exports = { createIndustryHistoryCheckpoint };
