"use strict";

// The durability fence a mining wing needs before it travels to its next site.
//
// Each fence is a whole Living Universe state write plus a durable flush. Asked
// once per site change, it ran about every 1.6 s on the dev world and was a
// third of all tick work, and almost every write of npcRuntimeState.
//
// Two rules make it cheaper without letting any wing travel before its new
// destination is durable:
//   - A fence covers every change made before it. A transition that was first
//     asked about before a later successful fence is already durable.
//   - An unobserved (virtual) wing waits for the next fence slot, at most one
//     every `intervalMs`, and is told when to ask again. A materialized wing,
//     which a player may be watching, still fences at once.
//
// #272: `persistQueued`, when given, stages the write without reconciling the
// persistence worker's in-flight batch on the tick thread. Its pending result
// carries the save's completion; until that resolves every wing is told to ask
// again in `queuedRetryMs` and nothing is written again, so a busy disk delays
// travel instead of freezing the tick, and a retry never re-dirties its own save.
function createMiningSiteFence({ persist, persistQueued, intervalMs = 5_000, queuedRetryMs = 1_000,
  queuedMaxWaitMs = 30_000 }) {
  let started = 0; // fences begun; fence k covers every change first asked before it began
  let durable = 0; // fences 0..durable-1 are durable
  let lastFenceAtMs = -Infinity;
  let waiting = null;
  const askedAt = new WeakMap();
  const work = { fences: 0, covered: 0, deferred: 0 };
  const queueWork = { queued: 0, waits: 0, late: 0 };
  function fence(nowMs, flight) {
    const pending = flight && flight.miningSiteTransition;
    if (pending && typeof pending === "object") {
      if (!askedAt.has(pending)) askedAt.set(pending, started);
      else if (durable > askedAt.get(pending)) return (work.covered++, true);
    }
    // A save still unacknowledged after queuedMaxWaitMs (a failed write stays
    // pending) falls back to the synchronous fence, which settles or refuses it.
    const late = waiting && !(nowMs >= waiting.sinceMs && nowMs - waiting.sinceMs < queuedMaxWaitMs);
    if (late) { waiting = null; queueWork.late++; }
    else if (waiting) {
      queueWork.waits++;
      return { deferred: true, retryAtMs: nowMs + queuedRetryMs };
    }
    const recent = nowMs >= lastFenceAtMs && nowMs - lastFenceAtMs < intervalMs;
    if (recent && !(flight && flight.materialized)) {
      work.deferred++;
      return { deferred: true, retryAtMs: lastFenceAtMs + intervalMs };
    }
    const result = persistQueued && !late ? persistQueued(nowMs) : persist(nowMs);
    if (result === true) {
      started += 1;
      durable = started;
      work.fences++;
      lastFenceAtMs = nowMs;
      return true;
    }
    if (!result || result.pending !== true || !result.completion) return false;
    const index = started++;
    lastFenceAtMs = nowMs;
    queueWork.queued++;
    const current = waiting = { sinceMs: nowMs };
    Promise.resolve(result.completion).then(() => {
      if (waiting !== current) return;
      waiting = null;
      durable = Math.max(durable, index + 1);
      work.fences++;
    });
    return { deferred: true, retryAtMs: nowMs + queuedRetryMs };
  }
  fence.work = work;
  fence.queueWork = queueWork;
  return fence;
}

module.exports = { createMiningSiteFence };
