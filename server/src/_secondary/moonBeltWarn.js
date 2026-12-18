"use strict";

// One WARN per belt and reason per five minutes for the moon belt mining paths.
//
// A moon belt slot waits on a durable fence while the persistence worker holds a
// batch. Every scene pass, survey and depletion note that met the same wait wrote
// its own "[Mining] moon belt N: MOON_BELT_FENCE_PENDING" line: 500-540 lines an
// hour on a fresh world, for one condition that clears by itself. The first line
// for a belt still appears at once; later ones inside the window are counted and
// reported on the next line that is let through ("N similar suppressed").
//
// Memory: one entry per (belt, reason) that warned in the last window, swept at
// most once a minute and hard-capped, so a world with 40,000 belts cannot grow it.

const WINDOW_MS = 5 * 60 * 1000;
const SWEEP_MS = 60 * 1000;
const MAX_ENTRIES = 4096;

function createMoonBeltWarn(options = {}) {
  const windowMs = options.windowMs || WINDOW_MS;
  const nowMs = options.nowMs || Date.now;
  // emit(line, level): level is "warn" or "info".
  const emit = options.emit || ((line, level) => require("../utils/logger")[level === "info" ? "info" : "warn"](line));
  const entries = new Map(); // "beltID|message" -> { atMs, suppressed }
  let lastSweepMs = -Infinity;

  function sweep(now) {
    if (now - lastSweepMs < SWEEP_MS && entries.size <= MAX_ENTRIES) return;
    lastSweepMs = now;
    for (const [key, entry] of entries) {
      // An entry that counted repeats is kept a while longer so the next line can report them.
      const age = now - entry.atMs;
      if (age >= windowMs && (entry.suppressed === 0 || age >= 6 * windowMs)) entries.delete(key);
    }
    // A flood of distinct belts inside one window: drop the oldest first.
    for (const key of entries.keys()) {
      if (entries.size <= MAX_ENTRIES) break;
      entries.delete(key);
    }
  }

  // b26 (b25 RUN 2: 2,753 lines for 2,747 belts in one stage): a pending fence is one store-wide wait
  // (a mining save still slicing), so it is one summary line per minute, not one line per belt. The first
  // wait after a quiet minute is reported at once. Belts are counted in a set capped like the entries.
  const PENDING = "MOON_BELT_FENCE_PENDING";
  const SUMMARY_MS = 60 * 1000;
  let pendingSince = -Infinity, pendingWaits = 0;
  const pendingBelts = new Set();
  // b29 (FIND health warnings, 20 Nov): the summary is INFO, 31-40 lines an hour at 10k that all cleared.
  // It is a WARN only when one belt has waited over STUCK_MS: reported waiting again and again, never
  // quiet for QUIET_MS. Log only; the fence and its retry are unchanged. A belt reported once cannot be
  // aged (the 1 s scene retry is silent), so this catches a belt that keeps hitting the wait.
  const STUCK_MS = 5 * 60 * 1000;
  const QUIET_MS = 2 * 60 * 1000;
  const waits = new Map(); // beltID -> { firstAtMs, lastAtMs }, capped like the entries
  const stuck = new Set();
  let longest = { ms: 0, beltID: null };
  function ageWait(key, now) {
    let wait = waits.get(key);
    if (wait && now - wait.lastAtMs > QUIET_MS) wait.firstAtMs = now; // the earlier wait ended
    if (wait) wait.lastAtMs = now;
    else if (waits.size < MAX_ENTRIES) waits.set(key, wait = { firstAtMs: now, lastAtMs: now });
    const waited = wait ? now - wait.firstAtMs : 0;
    if (waited < STUCK_MS) return;
    stuck.add(key);
    if (waited > longest.ms) longest = { ms: waited, beltID: key };
  }
  function summarizePending(beltID, now) {
    const key = String(beltID);
    if (pendingBelts.size < MAX_ENTRIES) pendingBelts.add(key);
    pendingWaits += 1;
    ageWait(key, now);
    if (now - pendingSince < SUMMARY_MS) return false;
    const minutes = pendingSince === -Infinity ? 0 : Math.max(1, Math.round((now - pendingSince) / 60000));
    const stuckNote = stuck.size === 0 ? "" : `; ${stuck.size} belt(s) waiting over ${STUCK_MS / 60000} min, ` +
      `longest ${Math.floor(longest.ms / 60000)} min (belt ${longest.beltID}): the mining save may be stuck`;
    emit(`[Mining] moon belts waiting for a mining save: ${pendingBelts.size} belt(s), ${pendingWaits} wait(s)` +
      (minutes ? ` in the last ${minutes} min` : "") + ` (${PENDING}; retried, not a failure)` + stuckNote,
      stuck.size === 0 ? "info" : "warn");
    pendingSince = now; pendingWaits = 0; pendingBelts.clear();
    stuck.clear(); longest = { ms: 0, beltID: null };
    for (const [id, wait] of waits) if (now - wait.lastAtMs > QUIET_MS) waits.delete(id); // once a minute at most
    return true;
  }

  function warn(beltID, error) {
    const message = String(error && error.message || error || "UNKNOWN");
    if (message === PENDING) return summarizePending(beltID, nowMs());
    const key = `${beltID}|${message}`;
    const now = nowMs();
    sweep(now);
    const entry = entries.get(key);
    if (entry && now - entry.atMs < windowMs) {
      entry.suppressed += 1;
      return false;
    }
    const suppressed = entry ? entry.suppressed : 0;
    entries.set(key, { atMs: now, suppressed: 0 });
    emit(`[Mining] moon belt ${beltID}: ${message}` +
      (suppressed > 0 ? ` (${suppressed} similar suppressed in the last ${Math.round(windowMs / 60000)} min)` : ""), "warn");
    return true;
  }

  return { warn, size: () => entries.size, pendingTracked: () => waits.size };
}

const shared = createMoonBeltWarn();

module.exports = { createMoonBeltWarn, warn: shared.warn, WINDOW_MS };
