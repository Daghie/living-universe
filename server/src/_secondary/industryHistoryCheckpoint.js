"use strict";

// A completion spans job, total and meta rows. A failed staging write must not
// reach the outbox as a partial batch. The native outbox/SQLite transaction owns
// crash recovery once the complete staged batch is handed off.
function createIndustryHistoryCheckpoint({ writeState, suspend, resume }) {
  let incomplete = false;
  return function checkpoint(state, options, legacyPath) {
    const result = writeState(state, incomplete ? { ...options, fullRewrite: true } : options, legacyPath);
    // A refusal that wrote nothing (a save torn between two row layouts) left no partial batch to guard.
    if (result?.torn === true) return result;
    if (!result?.success) {
      suspend("INDUSTRY_HISTORY_CHECKPOINT_INCOMPLETE");
      incomplete = true;
    } else if (incomplete) {
      resume();
      incomplete = false;
    }
    return result;
  };
}

module.exports = { createIndustryHistoryCheckpoint };
