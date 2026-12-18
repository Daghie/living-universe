"use strict";

// b22 A2 step 1 (#272/#361): one fence helper for tick-path callers.
//
// A caller that needs "my rows are durable" used to call flushTableSync, which
// reconciles the whole shared table on the game thread (or waits for the worker).
// handoffFence asks for the queued journal handoff instead. When the journal took
// the batch the rows are durable (the journal row is replayed on restart, exactly
// what flushDurably already treats as durable). When the worker still holds an
// earlier batch the answer is `pending`: the table stays queued, the caller keeps
// its rows and retries, and nothing waits on the tick thread.
//
// A repo without the queue API (or with the queue switched off) gets the old
// synchronous fence, so nothing changes there.

// Since-boot counts for the persistence summary line (capsuleerPendingRetries).
const fenceStats = { durable: {}, pending: {} };
const bump = (bucket, table) => { bucket[table] = (bucket[table] || 0) + 1; };
// b22.x A2 (#410, Perf cost note): a handoffOrSync caller whose fence is pending falls back to the
// synchronous fence and waits for the ack on the game thread (bounded by the 5 s sync deadline). Since the
// fix, that also covers a clean table whose last batch is not acknowledged yet, which used to answer durable
// at once. Count every fallback and its wait, per table, so the cost is visible in the summary line.
// The last WAIT_SAMPLES waits are kept for a p99 (a fixed ring, no growth).
const WAIT_SAMPLES = 256;
let syncFallbacks = {}, waitSamples = [], waitCursor = 0;
function recordSyncFallback(table, waitMs) {
  const row = syncFallbacks[table] || (syncFallbacks[table] = { count: 0, totalMs: 0, maxMs: 0 });
  row.count += 1; row.totalMs += waitMs; row.maxMs = Math.max(row.maxMs, waitMs);
  if (waitSamples.length < WAIT_SAMPLES) waitSamples.push(waitMs);
  else { waitSamples[waitCursor] = waitMs; waitCursor = (waitCursor + 1) % WAIT_SAMPLES; }
}
function syncFallbackP99Ms() {
  if (waitSamples.length === 0) return 0;
  const sorted = [...waitSamples].sort((a, b) => a - b);
  return sorted[Math.min(sorted.length - 1, Math.ceil(0.99 * sorted.length) - 1)];
}
function getFenceStats() {
  const fallbacks = {};
  for (const [table, row] of Object.entries(syncFallbacks)) fallbacks[table] = { ...row };
  return { durable: { ...fenceStats.durable }, pending: { ...fenceStats.pending },
    syncFallbacks: fallbacks, syncFallbackP99Ms: syncFallbackP99Ms() };
}
function resetFenceStatsForTests() {
  fenceStats.durable = {}; fenceStats.pending = {};
  syncFallbacks = {}; waitSamples = []; waitCursor = 0;
}

// A failed sync fence keeps its retry flags (busy, and timedOut = gave up at the 5 s deadline,
// the batch is still queued) so a caller can tell "retry later" from a real failure.
function failedFence(result) {
  const failed = { success: false, errorMsg: result && result.errorMsg || "FLUSH_FAILED" };
  if (result && (result.busy === true || isHeld(result))) failed.busy = true;
  if (result && result.timedOut === true) failed.timedOut = true;
  if (result && result.pending === true) failed.pending = true;
  return failed;
}

// 261108.1 holdTableFlush: a table its owner holds (a multi-row compensation being staged)
// refuses every flush with TABLE_FLUSH_HELD until the release, which schedules the flush
// itself. That is a wait, not a failure: answer `pending` so a fenced caller retries quietly.
function isHeld(result) {
  return Boolean(result && result.errorMsg === "TABLE_FLUSH_HELD");
}

function heldPending(table, epoch) {
  bump(fenceStats.pending, table);
  return { success: true, durable: false, pending: true, held: true, epoch };
}

function queueSupported(repo) {
  return typeof repo.flushTableAsync === "function" &&
    typeof repo.getTableJournalEpoch === "function" &&
    repo.isDurableFenceQueueEnabled?.() === true;
}

// -> { success: true, durable: true }            rows are in the journal
//    { success: true, durable: false, pending: true, epoch }   retry later
//    { success: false, errorMsg }                 a real failure
function handoffFence(repo, table, options = {}) {
  if (!queueSupported(repo)) {
    const result = repo.flushTableSync(table, options);
    if (isHeld(result)) return heldPending(table, null);
    return result && result.success === true
      ? { success: true, durable: true }
      : failedFence(result);
  }
  // b24 epoch-ack window: store the mark (batches taken, in flight included), not the epoch.
  const epoch = typeof repo.getTableJournalMark === "function"
    ? repo.getTableJournalMark(table) : repo.getTableJournalEpoch(table);
  const result = repo.flushTableAsync(table, { queue: true });
  if (isHeld(result)) return heldPending(table, epoch);
  if (!result || result.success !== true) {
    return { success: false, errorMsg: result && result.errorMsg || "FLUSH_FAILED" };
  }
  if (result.blocked === true || result.pendingDirty === true) {
    bump(fenceStats.pending, table);
    return { success: true, durable: false, pending: true, epoch };
  }
  bump(fenceStats.durable, table);
  return { success: true, durable: true };
}

// Handoff first; when the worker is busy, fall back to the synchronous fence.
// For callers that cannot yet retry (their contract is "durable on return"):
// they still skip the second write of the journal batch whenever the worker is idle.
function handoffOrSync(repo, table, options = {}) {
  const fenced = handoffFence(repo, table, options);
  // LU #430a: a bounded fallback already answered pending; do not fence twice.
  if (fenced.pending !== true || fenced.success === false) return fenced;
  // A held table refuses the synchronous fence too: report the retryable wait.
  if (fenced.held === true) return { success: false, errorMsg: "TABLE_FLUSH_HELD", busy: true };
  const waitStart = performance.now();
  const result = repo.flushTableSync(table, options);
  recordSyncFallback(table, performance.now() - waitStart);
  return result && result.success === true
    ? { success: true, durable: true }
    : failedFence(result);
}

module.exports = { handoffFence, handoffOrSync, queueSupported, getFenceStats, resetFenceStatsForTests };
