"use strict";
// Owner decision, 24 Oct 2026: a mining or checkpoint step that has to queue
// behind the persistence worker's in-flight batch waits (returns pending/false)
// instead of reconciling on the game thread. Callers retry the same step; the
// final result is identical, only later. This helper is that retry.
const { setTimeout: delay } = require("node:timers/promises");

async function finishPending(action, accept = result => result?.pending !== true && result !== false, label = "step", waitMs = 10000) {
  // The deadline bounds the WAIT, not the work: it starts when the step first answers pending. A first attempt that is itself
  // long (a whole start-up, 7+ s on a loaded slot) used to spend the 10 s before the worker's acknowledgement could arrive.
  let waitStartedAt = null;
  let last;
  for (;;) {
    try { const result = await action(); last = result; if (accept(result)) return result; }
    catch (error) { if (error.pending !== true) throw error; }
    if (waitStartedAt === null) waitStartedAt = Date.now();
    if (Date.now() - waitStartedAt >= waitMs) break;
    await delay(10);
  }
  throw new Error(`${label} stayed pending past the fixture deadline; last=${JSON.stringify(last)}`);
}

// A queued checkpoint may throw its existing pending code instead of returning
// false. Retry only the codes the case names, after the real worker ack. An
// unexpected error still reaches the original test immediately.
async function waitForSave(...tables) {
  const database = require("../../src/gameStore");
  let timer;
  try {
    await Promise.race([
      Promise.all((tables.length ? tables : ["npcRuntimeState"]).map(table => database.waitForTableFlush(table))),
      new Promise((resolve, reject) => {
        timer = setTimeout(() => reject(new Error("save acknowledgment stayed pending past the fixture deadline")), 10000);
      }),
    ]);
  } finally { clearTimeout(timer); }
}

async function finishPendingSave(action, { pendingErrors = [], accept, label = "checkpoint", tables = [] } = {}) {
  return finishPending(async () => {
    let result;
    try { result = await action(); }
    catch (error) {
      if (!pendingErrors.includes(error.message)) throw error;
      result = false;
    }
    await waitForSave(...tables);
    return result;
  }, accept, label);
}

module.exports = { finishPending, finishPendingSave, waitForSave };
