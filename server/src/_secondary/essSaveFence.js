"use strict";

// LU's save step behind stock's dynamic-resource repository write (services/dynamic/essRepository.js):
// the table is on disk before write() returns, or memory is put back and the write throws.
//
// X1-c2 (bounded game-thread fences): { bounded: true, caller } takes the shared #430 bounded fence for
// ONE derived-state caller (the dynamic-bounty maintain, whose value is the bank's projection recomputed
// from killmails + time by the next maintain). A fence still PENDING keeps memory as written (a restore
// would split memory from the batch that still commits), does not throw, and answers { pending: true };
// the next full fence lands it. Settlement intents and every other writer keep the full fence.
function saveOrRestore({ repository, table, check, previous, options = {} }) {
  let flush;
  try {
    if (options.bounded === true) {
      const syncWaitMs = require("./persistenceSyncBudget").getSyncWaitMs();
      flush = repository.flushTableSync(table, { syncWaitMs, caller: options.caller || "dynamic.ess" });
      if (flush && flush.pending === true) return { pending: true };
    } else flush = repository.flushTableSync(table);
    check(flush);
  } catch (error) {
    const restored = repository.write(table, "/", previous, { force: true });
    if (restored?.success && flush?.errorMsg === "FLUSH_ERROR") {
      error.code = "DYNAMIC_RESOURCE_FLUSH_ERROR";
    }
    throw error;
  }
  return undefined;
}

module.exports = { saveOrRestore };
