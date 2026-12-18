"use strict";

const WINDOW_MS = 60_000;
const emptyWindow = () => ({ passes: 0, visits: 0, visitsPerPassMax: 0, visitMs: 0, visitMsMax: 0,
  checkpointVisits: 0, checkpointVisitsMs: 0, checkpointCalls: 0, checkpointMs: 0, checkpointFailures: 0 });

// Constant-sized, transient counters. The budget clock is deliberately separate:
// reading a diagnostic clock must not consume a caller's scheduler clock samples.
function createRecoveryDiagnostics({ queue, phaseForKey, summary, clock = () => performance.now() }) {
  let window = emptyWindow(), startedAtMs, visit = null;
  function beginVisit() {
    if (summary) visit = { started: clock(), checkpointCalls: 0, checkpointMs: 0, checkpointFailures: 0, depth: 0 };
  }
  function endVisit(counted = true) {
    if (!visit) return;
    const elapsed = Math.max(0, clock() - visit.started);
    if (counted) window.visits++;
    window.visitMs += elapsed;
    window.visitMsMax = Math.max(window.visitMsMax, elapsed);
    if (visit.checkpointCalls) {
      window.checkpointVisits++;
      window.checkpointVisitsMs += elapsed;
      window.checkpointCalls += visit.checkpointCalls;
      window.checkpointMs += visit.checkpointMs;
      window.checkpointFailures += visit.checkpointFailures;
    }
    visit = null;
  }
  function measureCheckpoint(checkpoint, nowMs) {
    const current = visit;
    if (!current) return checkpoint(nowMs);
    const outer = current.depth++ === 0, started = outer ? clock() : 0;
    let success = false;
    try {
      const result = checkpoint(nowMs);
      success = result === true;
      return result;
    } finally {
      current.depth--;
      current.checkpointCalls++;
      if (!success) current.checkpointFailures++;
      // Nested fences count as calls, but their time is included only once.
      if (outer) current.checkpointMs += Math.max(0, clock() - started);
    }
  }
  // A shared loss save belongs to the visits that deferred into it: its time
  // and fences are measured like a visit's, without counting another visit.
  function measureShared(action) {
    if (!summary || visit) return action();
    beginVisit();
    try { return action(); }
    finally { endVisit(false); }
  }
  function endPass(nowMs, visited) {
    if (!summary) return;
    startedAtMs ??= nowMs;
    window.passes++;
    window.visitsPerPassMax = Math.max(window.visitsPerPassMax, visited);
    if (nowMs - startedAtMs < WINDOW_MS) return;
    const measured = window, windowMs = nowMs - startedAtMs;
    window = emptyWindow(); startedAtMs = nowMs;
    const head = queue.peek();
    if (!head || head.dueAtMs >= nowMs) return;
    const due = { travelling: 0, boarding: 0, home: 0, settling: 0, migrating: 0, rejoining: 0, hold: 0, retry: 0, other: 0 };
    let overdue = 0;
    // Once per window, walk only the due heap prefix; future subtrees are pruned.
    // No pilot roster, completed history, table copies or additional index.
    queue.forEachDue(nowMs, (key, dueAtMs) => {
      if (dueAtMs < nowMs) overdue++;
      const phase = phaseForKey(key);
      due[Object.hasOwn(due, phase) ? phase : "other"]++;
    });
    summary({ ...measured, windowMs, visitsPerPassAvg: measured.visits / measured.passes,
      visitMsAvg: measured.visits ? measured.visitMs / measured.visits : 0,
      queued: queue.size, overdue, oldestOverdueMs: nowMs - head.dueAtMs, due });
  }
  function clear() { window = emptyWindow(); startedAtMs = undefined; visit = null; }
  return { beginVisit, endVisit, measureCheckpoint, measureShared, endPass, clear };
}

module.exports = { createRecoveryDiagnostics };
