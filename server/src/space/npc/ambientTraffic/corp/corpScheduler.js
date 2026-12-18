"use strict";

// LANE A FOUNDATION (item 87) - the corp flight scheduler.
//
// ONE unref'd timer; wake = min(nextTransitionAtMs) over the corp flight map; a 1 s
// floor while any flight is materialized; zero work when every flight is docked. It
// never scans the LU population and keeps no LU deadline-queue entry (REVIEW-87 C1).
//
// FROZEN INTERFACE (lanes B/C/D may call `kick` only):
//   createCorpScheduler({ flights, now, tick, floorMs, log })
//     state() -> { armed, wakeAtMs, flights }
//     kick(atMs?) -> re-arm at the earliest due time
//     stop()
//     _testing: { fire(nowMs?) } -> runs one tick synchronously (tests, no timer)

const { simNow } = require("../livingSimClock");

function createCorpScheduler(d) {
  const flights = d.flights;
  const now = d.now || simNow;
  const tick = d.tick;
  const floorMs = Number(d.floorMs) || 1000;
  // R9: the shortest wait between two wakes. `floorMs` is a CEILING on the wait (a materialized
  // flight is ticked at least that often); nothing bounded the wait from below, so a due time
  // in the past re-armed at 0 ms and the timer spun (~100 passes/s with 50 flying members).
  // 250 ms: journey legs run in whole seconds (physical cadence 1 s, dwell 5 s), so a quarter
  // of a second is invisible to play, and a stuck mover costs <= 4 passes/s, never a spin.
  const minRearmMs = Math.min(250, floorMs);
  const log = d.log || null;
  let timer = null;
  let wakeAtMs = 0;

  function nextDueMs() {
    let due = Infinity;
    for (const mover of flights().values()) {
      const at = Number(mover.nextTransitionAtMs);
      // v2: 0/absent = docked or idle, never "due now"; otherwise a docked flight
      // would keep the timer spinning at 0 ms after the last real tick.
      if (Number.isFinite(at) && at > 0 && at < due) due = at;
    }
    return due;
  }

  function anyMaterialized() {
    for (const mover of flights().values()) if (mover.materialized === true) return true;
    return false;
  }

  function arm(atMs) {
    if (timer) { clearTimeout(timer); timer = null; }
    const wanted = Number(atMs);
    const nowMs = now();
    // kick(atMs) never arms LATER than the earliest flight already due (R9 sibling check: an
    // ensure()/assign() kick used to replace an earlier armed wake with its own later one).
    const due = Number.isFinite(wanted) ? Math.min(wanted, nextDueMs()) : nextDueMs();
    if (!Number.isFinite(due)) { wakeAtMs = 0; return false; }
    // A materialized flight still ticks at the 1 s floor; a docked one waits its deadline.
    // Never sooner than minRearmMs from now: a past/now due time is not a 0 ms re-arm.
    const at = Math.max(anyMaterialized() ? Math.min(due, nowMs + floorMs) : due, nowMs + minRearmMs);
    wakeAtMs = at;
    timer = setTimeout(() => { timer = null; run(now()); }, Math.max(0, at - nowMs));
    if (typeof timer.unref === "function") timer.unref();
    return true;
  }

  function run(atMs) {
    const stats = tick(Number(atMs) || now());
    arm();
    return stats;
  }

  return {
    kick: atMs => arm(atMs),
    start: () => arm(),
    stop: () => { if (timer) { clearTimeout(timer); timer = null; } wakeAtMs = 0; },
    state: () => ({ armed: Boolean(timer), wakeAtMs, flights: flights().size, log }),
    _testing: { fire: atMs => run(Number(atMs) || now()), nextDueMs, anyMaterialized },
  };
}

module.exports = { createCorpScheduler };
