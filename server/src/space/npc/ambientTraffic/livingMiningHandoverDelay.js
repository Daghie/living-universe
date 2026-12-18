"use strict";

// How long a virtual (off-grid) mining duty waits between "intent staged" and "source debited", in real time,
// as the player feels it. The b26 budgeted diff turns one long save turn into a few pending answers, so a
// completion can wait for the save to catch up (#371 / #517). Counters only: nothing here changes a duty.
//
// Memory: one entry per duty still waiting (capped), and at most MAX_WINDOW_SAMPLES delays per window.
// Logging: one line per window, written by whichever begin()/end() call first finds the window over
// (no timer), and only when there is something to say.

const WINDOW_MS = 5 * 60 * 1000;
const MAX_TRACKED = 4096;
const MAX_WINDOW_SAMPLES = 2048;
// A duty that never reaches end() (flight lost between staging and the debit, intent dropped) is forgotten at the
// next window summary once it has waited this long, and counted as `expired`.
const EXPIRE_MS = 2 * 60 * 60 * 1000;

function createHandoverDelay(options = {}) {
  const now = options.now || (() => Date.now());
  const windowMs = options.windowMs || WINDOW_MS;
  const maxTracked = options.maxTracked || MAX_TRACKED;
  const expireMs = options.expireMs || EXPIRE_MS;
  const log = options.log || null;
  const waiting = new Map(); // key -> start ms
  const totals = { begun: 0, completed: 0, failed: 0, untracked: 0, expired: 0, totalMs: 0, maxMs: 0 };
  let samples = [];
  let windowMax = 0, windowCompleted = 0, windowStartedAt = null;

  function percentile(sorted, p) {
    return sorted.length ? sorted[Math.max(0, Math.ceil(p * sorted.length) - 1)] : 0;
  }

  function maybeSummarize(at) {
    if (windowStartedAt === null) windowStartedAt = at;
    if (at - windowStartedAt < windowMs) return;
    // Drop duties that can no longer finish, so a lost duty cannot fill the table or inflate oldest= for the rest of the process.
    let expiredNow = 0;
    for (const [id, start] of waiting) {
      if (at - start >= expireMs) { waiting.delete(id); expiredNow += 1; }
    }
    totals.expired += expiredNow;
    if (log && log.info && (windowCompleted > 0 || waiting.size > 0 || expiredNow > 0)) {
      const sorted = samples.slice().sort((a, b) => a - b);
      let oldest = 0;
      for (const start of waiting.values()) oldest = Math.max(oldest, at - start);
      log.info(`[MiningHandover] ${windowCompleted} duty completion(s) in the last ${Math.round((at - windowStartedAt) / 60000)} min: ` +
        `delay p50=${Math.round(percentile(sorted, 0.5))} ms p95=${Math.round(percentile(sorted, 0.95))} ms max=${Math.round(windowMax)} ms; ` +
        `waiting=${waiting.size} oldest=${Math.round(oldest / 1000)} s` +
        `${expiredNow ? ` expired=${expiredNow}` : ""} (hand-over save, real time)`);
    }
    samples = []; windowMax = 0; windowCompleted = 0; windowStartedAt = at;
  }

  // The duty's intent was just staged. Idempotent: a retry of the same duty keeps its first start.
  function begin(key) {
    const at = now();
    maybeSummarize(at);
    const id = String(key);
    if (waiting.has(id)) return;
    if (waiting.size >= maxTracked) {
      totals.untracked += 1;
      return;
    }
    waiting.set(id, at);
    totals.begun += 1;
  }

  // The duty settled ("ok") or ended without a debit ("failed"). A duty begun before a restart is not tracked.
  function end(key, outcome = "ok") {
    const at = now();
    const id = String(key);
    const start = waiting.get(id);
    if (start === undefined) {
      maybeSummarize(at);
      return;
    }
    waiting.delete(id);
    if (outcome === "ok") {
      const delayMs = Math.max(0, at - start);
      totals.completed += 1;
      totals.totalMs += delayMs;
      if (delayMs > totals.maxMs) totals.maxMs = delayMs;
      windowCompleted += 1;
      if (delayMs > windowMax) windowMax = delayMs;
      if (samples.length < MAX_WINDOW_SAMPLES) samples.push(delayMs);
    } else {
      totals.failed += 1;
    }
    maybeSummarize(at);
  }

  function snapshot() {
    const sorted = samples.slice().sort((a, b) => a - b);
    return { ...totals, waiting: waiting.size, windowP95Ms: percentile(sorted, 0.95), windowMaxMs: windowMax };
  }

  return { begin, end, snapshot };
}

module.exports = { createHandoverDelay, WINDOW_MS, EXPIRE_MS };
