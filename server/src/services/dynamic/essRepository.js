"use strict";

// ESS owns banks and settlement intents; wallet and item receipts stay with
// their respective authorities. Always read detached state across an await.
const { createTableRepository } = require("../../gameStore/tableRepository");
const repository = createTableRepository("service:dynamic");
const TABLE_NAME = "dynamicResourceRuntime";
function check(result) {
  if (!result?.success) throw new Error(result?.errorMsg || "ESS_STORE_FAILED");
  return result.data;
}
function read() {
  repository.ensureTable(TABLE_NAME);
  return { version: 1, systems: {}, funding: {}, settlements: {}, unlocks: {}, losses: {}, ...structuredClone(check(repository.read(TABLE_NAME, "/")) || {}) };
}
// X1-c2 (port 261126.2, bounded game-thread fences): write(next, { bounded: true, caller }) takes the shared #430 bounded fence for ONE derived-state caller (the dynamic-bounty
// maintain, whose value is the bank's projection recomputed from killmails + time by the next maintain). A fence still PENDING keeps memory as written (no restore: the
// restore would split memory from the batch that still commits), does not throw, and answers { pending: true }; the next full fence lands it. Any other failure is today's
// restore + throw. Settlement intents and every other writer keep the full fence (no options).
function write(next, options = {}) {
  const previous = read();
  check(repository.write(TABLE_NAME, "/", next));
  let flush;
  try {
    if (options.bounded === true) {
      flush = repository.flushTableSync(TABLE_NAME, { syncWaitMs: require("../../_secondary/persistenceSyncBudget").getSyncWaitMs(), caller: options.caller || "dynamic.ess" });
      if (flush && flush.pending === true) return { pending: true };
    } else flush = repository.flushTableSync(TABLE_NAME);
    check(flush);
  } catch (error) {
    const restored = repository.write(TABLE_NAME, "/", previous, { force: true });
    if (restored?.success && flush?.errorMsg === "FLUSH_ERROR") {
      error.code = "DYNAMIC_RESOURCE_FLUSH_ERROR";
    }
    throw error;
  }
}
function mutate(callback, options = {}) {
  const next = read();
  const result = callback(next);
  write(next, options);
  return result;
}
module.exports = { TABLE_NAME, read, write, mutate, check };
