"use strict";

// #430a. Only resumable owners opt in. No setting changes an ordinary custody,
// startup or shutdown fence's existing five-second durability contract.
const { performance } = require("node:perf_hooks");
const schema = [{
  domain: "xeve", section: "performance", key: "persistenceTickSyncWaitMs",
  defaultValue: 250, envVar: "EVEJS_PERSISTENCE_TICK_SYNC_WAIT_MS", envType: "number",
  minValue: 50, maxValue: 1000,
  description: ["Maximum shared synchronous wait budget for opted-in resumable persistence fences, in milliseconds."],
  validValues: "50 to 1000 milliseconds.",
}];
function getSyncWaitMs() {
  const value = Number(require("../config").persistenceTickSyncWaitMs);
  return Math.max(50, Math.min(1000, Number.isFinite(value) ? value : 250));
}
function createSyncWaitBudget({ clock = () => performance.now(), getCapacity = () => 250 } = {}) {
  // At most the worker's bounded set of outstanding table batches. Successes
  // are never cached: a later mutation always needs its own acknowledgment.
  const pending = new Map();
  // The token bucket enforces capacity/refill. The rolling ceiling also keeps
  // the initial burst plus its refill within the ruling's one-second wait cap.
  // Charges in one wall millisecond coalesce: at most 1001 retained slots, with
  // amortized constant work and no history per caller, mission or pilot.
  const charges = new Array(1001);
  let head = 0, count = 0, spent = 0, tokens = null, refilledAt = clock();
  function reserve(requested) {
    const now = clock(), configured = Number(getCapacity());
    const capacity = Math.max(50, Math.min(1000, Number.isFinite(configured) ? configured : 250));
    tokens = tokens === null ? capacity
      : Math.min(capacity, tokens + Math.max(0, now - refilledAt) * capacity / 1000);
    refilledAt = now;
    while (count && charges[head].at <= now - 1000) {
      spent = Math.max(0, spent - charges[head].ms);
      charges[head] = undefined; head = (head + 1) % charges.length; count--;
    }
    const ms = Math.floor(Math.min(requested, tokens, Math.max(0, capacity - spent)));
    if (ms <= 0) return null;
    const at = Math.ceil(now), tail = count ? charges[(head + count - 1) % charges.length] : null;
    let charge;
    if (tail && tail.at === at) charge = tail;
    else {
      if (count === charges.length) return null;
      charge = { at, ms: 0 }; charges[(head + count++) % charges.length] = charge;
    }
    tokens -= ms; spent += ms; charge.ms += ms;
    return { ms, charge, startedAt: now, capacity };
  }
  function finish(allocation) {
    const unused = Math.max(0, allocation.ms - Math.max(0, clock() - allocation.startedAt));
    tokens = Math.min(allocation.capacity, tokens + unused);
    spent = Math.max(0, spent - unused); allocation.charge.ms -= unused;
  }
  function acknowledge(table, operationId) {
    if (pending.get(table) === operationId) pending.delete(table);
  }
  function startWait(syncWaitMs, caller) {
    const deadline = clock() + Math.max(0, syncWaitMs);
    return {
      wait(table, operationId, waitDirect) {
        const left = Math.max(0, deadline - clock());
        const allocation = pending.get(table) === operationId ? null : reserve(left);
        const remaining = allocation ? allocation.ms : 0;
        if (remaining <= 0) {
          pending.set(table, operationId);
          return { durable: false, timedOut: true, error: "persistence worker direct wait timed out" };
        }
        try {
          const result = waitDirect(operationId, remaining, caller);
          if (result.timedOut === true) pending.set(table, operationId);
          return result;
        } finally { finish(allocation); }
      },
    };
  }
  return { startWait, acknowledge };
}
const sharedSyncWaitBudget = createSyncWaitBudget({ getCapacity: getSyncWaitMs });
module.exports = { schema, getSyncWaitMs, createSyncWaitBudget, sharedSyncWaitBudget };
