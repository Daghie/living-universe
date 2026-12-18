"use strict";

// R39 round 1 (1 Dec 18:18), F1: the one-station sweep and the first side-surplus pass ran inside the
// post-boot save burst. Measured on the c75d75a37 rehearsal: livingCorporationStock custody fences
// 1,942 ms at 15:17:22 (caller stock.custody:faction.credit) and 2,173 ms at 15:17:44 (faction.moveStock,
// waiting behind 38.8 MB of queued batches), and the first WAL minutes at 105k/140k/197k frames. The sweep
// and the side-surplus offers are both idempotent and eventual, so they wait until the world has settled:
// nothing before boot+10 min.
//
// W38 'arm only' pattern (livingEconomyRuntime's custody compaction): the FIRST pass only arms the timer
// and does no work. The first pulse after boot IS boot time for this runtime, so a slow or late first
// pulse can never let the work land early, and no separate wall-clock boot stamp has to be threaded here.
const BOOT_DEFER_MS = 10 * 60 * 1_000;

function createBootDefer({ delayMs = BOOT_DEFER_MS } = {}) {
  let armedAtMs = null;
  // true = still deferred: this pass must do nothing.
  return function defer(nowMs) {
    const now = Number(nowMs);
    // No usable clock: keep the old behaviour rather than stall the feature forever. Both production
    // call sites pass the pulse's own nowMs (sim time), so this branch is test-only.
    if (!Number.isFinite(now)) return false;
    if (armedAtMs === null) {
      armedAtMs = now;
      return delayMs > 0;
    }
    return now - armedAtMs < delayMs;
  };
}

module.exports = { BOOT_DEFER_MS, createBootDefer };
